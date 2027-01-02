<script>
	import { enhance } from '$app/forms';
	import { beforeNavigate, goto } from '$app/navigation';
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { createUnsavedNavigationGuard } from '#lib/client/navigation';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconLoaderCircle from '@lucide/svelte/icons/loader-circle';
	import IconPackage from '@lucide/svelte/icons/package';
	import IconPencil from '@lucide/svelte/icons/pencil';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconReceiptText from '@lucide/svelte/icons/receipt-text';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconSettings from '@lucide/svelte/icons/settings';
	import IconShieldAlert from '@lucide/svelte/icons/shield-alert';
	import IconStore from '@lucide/svelte/icons/store';
	import IconTag from '@lucide/svelte/icons/tag';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconTruck from '@lucide/svelte/icons/truck';
	import IconX from '@lucide/svelte/icons/x';
	import AdminHero from '#lib/components/admin/AdminHero.svelte';
	import AdminNotice from '#lib/components/admin/AdminNotice.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';

	/** @type {Record<string, any>} */
	let { data, form } = $props();

	/** @param {any} value */
	function cleanText(value) {
		return String(value || '').trim();
	}

	/** @param {any} value */
	function normalizeKey(value) {
		return cleanText(value).toLowerCase();
	}

	/** @param {any} value */
	function toTitleCase(value) {
		return cleanText(value)
			.replace(/[_-]+/g, ' ')
			.replace(/\b\w/g, (char) => char.toUpperCase());
	}

	/** @param {any} source */
	function buildQueryNavKey(source) {
		return [
			cleanText(source?.tab),
			cleanText(source?.section),
			cleanText(source?.status),
			cleanText(source?.printfulStatus)
		].join('|');
	}

	/**
	 * @param {any[]} methods
	 * @param {string} field
	 * @param {string} fallback
	 */
	function createMethodFieldMap(methods, field, fallback) {
		/** @type {Record<string, string>} */
		const map = {};
		for (const method of methods ?? []) {
			if (method?.id) {
				map[method.id] = cleanText(method[field]) || fallback;
			}
		}
		return map;
	}

	let variantDraftSeq = 1;
	function createBlankVariantRow() {
		variantDraftSeq += 1;
		return {
			id: `draft-variant-${variantDraftSeq}`,
			name: '',
			size: '',
			color: '',
			sku: '',
			price_dollars: ''
		};
	}

	let lastAppliedNavKey = $state(untrack(() => buildQueryNavKey(data)));
	let manageTab = $state(untrack(() => cleanText(data?.tab) || 'orders'));
	let settingsPrintfulOpen = $state(untrack(() => data?.section === 'printful'));
	let settingsTaxOpen = $state(untrack(() => data?.section === 'tax'));
	let settingsFulfillmentOpen = $state(untrack(() => data?.section === 'fulfillment'));
	let orderStatusFilter = $state(untrack(() => cleanText(data?.status) || 'paid'));

	let printfulActionState = $state('');
	/** @type {Record<string, number>} */
	let savingDirtyForms = $state({});
	/** @type {Record<string, boolean>} */
	let dirtyForms = $state({});
	let leaveConfirmOpen = $state(false);
	let productQuery = $state('');
	let productSourceFilter = $state('all');
	let productStatusFilter = $state('all');
	let productTypeFilter = $state('all');
	let productModalId = $state('');
	let productModalOpen = $state(false);
	/** @type {HTMLDialogElement | null} */
	let productDialogEl = $state(null);
	/** @type {(() => void) | null} */
	let releaseProductModalScrollLock = null;
	/** @type {HTMLElement | null} */
	let productModalReturnFocusEl = null;
	let productModalFocusRestorePending = false;
	/** @type {string[] | null} */
	let productModalFallbackSelectors = null;
	const DEFAULT_PRODUCT_MODAL_FALLBACKS = [
		'button[data-catalog-edit-product]',
		'#catalog-product-search',
		'button[aria-controls="create-product-form"]'
	];
	let createProductOpen = $state(
		untrack(() => (data?.products?.length ?? 0) === 0 || Boolean(form?.error))
	);

	/**
	 * @typedef {{
	 *   title: string;
	 *   description?: string;
	 *   details?: Array<{ label: string; value: string }>;
	 *   warning?: string;
	 *   confirmLabel?: string;
	 *   busyLabel?: string;
	 *   cancelLabel?: string;
	 *   tone?: 'danger' | 'warning' | 'primary';
	 *   returnFocusEl?: HTMLElement | null;
	 *   onConfirm: () => void | Promise<void>;
	 * }} ConfirmDialogState
	 */

	/**
	 * @typedef {{
	 *   title: string;
	 *   description: string;
	 *   details?: Array<{ label: string; value: string }>;
	 *   warning: string;
	 *   confirmLabel: string;
	 *   busyLabel: string;
	 *   focusFallback?: import('#lib/components/ui/modalDialog.js').DialogFocusCandidate[];
	 * }} DestructiveConfirmSpec
	 */

	let confirmDialogOpen = $state(false);
	let destructiveSubmitting = $state(false);
	/** @type {ConfirmDialogState} */
	let confirmDialogConfig = $state({
		title: 'Confirm action',
		description: '',
		details: [],
		warning: '',
		confirmLabel: 'Confirm',
		busyLabel: '',
		cancelLabel: 'Cancel',
		tone: 'danger',
		returnFocusEl: null,
		onConfirm: () => {}
	});

	/** @type {HTMLFormElement | null} */
	let confirmedSubmitFormEl = null;
	/** @type {(() => void) | null} */
	let pendingConfirmResolve = null;
	/**
	 * @type {{
	 *   triggerEl: HTMLElement | null;
	 *   focusFallback: import('#lib/components/ui/modalDialog.js').DialogFocusCandidate[];
	 * } | null}
	 */
	let pendingConfirmFocusRestore = null;

	/**
	 * @param {ConfirmDialogState} config
	 */
	function openConfirmDialog(config) {
		confirmDialogConfig = {
			title: config.title,
			description: config.description || '',
			details: Array.isArray(config.details) ? config.details : [],
			warning: config.warning || '',
			confirmLabel: config.confirmLabel || 'Confirm',
			busyLabel: config.busyLabel || '',
			cancelLabel: config.cancelLabel || 'Cancel',
			tone: config.tone || 'danger',
			returnFocusEl:
				config.returnFocusEl instanceof HTMLElement
					? config.returnFocusEl
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null,
			onConfirm: config.onConfirm
		};
		confirmDialogOpen = true;
	}

	/**
	 * @param {HTMLFormElement} formElement
	 * @param {HTMLElement | null} triggerEl
	 * @param {import('#lib/components/ui/modalDialog.js').DialogFocusCandidate[]} focusFallback
	 * @returns {Promise<void>}
	 */
	function submitConfirmedForm(formElement, triggerEl, focusFallback) {
		if (!formElement || !formElement.isConnected || destructiveSubmitting) {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			confirmedSubmitFormEl = formElement;
			pendingConfirmResolve = resolve;
			pendingConfirmFocusRestore = { triggerEl, focusFallback };
			try {
				formElement.requestSubmit();
			} catch (error) {
				confirmedSubmitFormEl = null;
				pendingConfirmResolve = null;
				pendingConfirmFocusRestore = null;
				resolve();
				throw error;
			}
			// If enhance did not synchronously consume the submit event, do not leave the dialog stuck busy.
			if (confirmedSubmitFormEl === formElement) {
				confirmedSubmitFormEl = null;
				pendingConfirmResolve = null;
				pendingConfirmFocusRestore = null;
				resolve();
			}
		});
	}

	/**
	 * Intercepts a destructive `<form>` submission before it posts, opens the shared
	 * `ConfirmDialog`, and replays `requestSubmit()` on the original form once confirmed
	 * so its existing `use:enhance` handler runs while keeping the dialog in its busy state.
	 *
	 * @param {(input?: any) => DestructiveConfirmSpec} getSpec
	 * @param {(input: any) => any} innerEnhance
	 */
	function createConfirmedEnhance(getSpec, innerEnhance) {
		return (/** @type {any} */ input) => {
			const { formElement, submitter, cancel } = input;
			if (confirmedSubmitFormEl !== formElement) {
				cancel();
				if (confirmDialogOpen || destructiveSubmitting) return;
				const spec = getSpec(input);
				const triggerEl =
					submitter instanceof HTMLElement
						? submitter
						: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
				const focusFallback = Array.isArray(spec.focusFallback) ? spec.focusFallback : [];
				openConfirmDialog({
					title: spec.title,
					description: spec.description,
					details: spec.details ?? [],
					warning: spec.warning,
					confirmLabel: spec.confirmLabel,
					busyLabel: spec.busyLabel,
					cancelLabel: 'Cancel',
					tone: 'danger',
					returnFocusEl: triggerEl,
					onConfirm: () => submitConfirmedForm(formElement, triggerEl, focusFallback)
				});
				return;
			}

			confirmedSubmitFormEl = null;
			const resolvePending = pendingConfirmResolve;
			pendingConfirmResolve = null;
			const focusRestore = pendingConfirmFocusRestore;
			pendingConfirmFocusRestore = null;
			destructiveSubmitting = true;

			/** @type {any} */
			let innerResultHandler;
			try {
				innerResultHandler = innerEnhance(input);
			} catch (error) {
				destructiveSubmitting = false;
				resolvePending?.();
				throw error;
			}

			return async (/** @type {any} */ resultInput) => {
				try {
					if (typeof innerResultHandler === 'function') {
						await innerResultHandler(resultInput);
					} else {
						await resultInput.update({ reset: false, navigate: false });
					}
				} finally {
					destructiveSubmitting = false;
					resolvePending?.();
					if (focusRestore) {
						void tick()
							.then(() => tick())
							.then(() => {
								restoreDialogFocus(focusRestore.triggerEl, focusRestore.focusFallback);
							});
					}
				}
			};
		};
	}

	function getDisconnectPrintfulConfirmSpec() {
		const connectedChoice = (data.printfulStores ?? []).find(
			(/** @type {any} */ choice) => Number(choice.id) === Number(data.store?.printful_store_id)
		);
		const connectedStoreLabel = connectedChoice?.name
			? cleanText(connectedChoice.name)
			: data.store?.printful_store_id
				? `Printful Store #${data.store.printful_store_id}`
				: '';
		/** @type {Array<{ label: string; value: string }>} */
		const details = [
			{ label: 'Merch store', value: cleanText(data.store?.name) || 'Main Merch Store' }
		];
		if (connectedStoreLabel) {
			details.push({ label: 'Printful store', value: connectedStoreLabel });
		}
		details.push({
			label: 'Auto-sync',
			value: data.store?.printful_sync_enabled === true ? 'Enabled' : 'Disabled'
		});
		return {
			title: 'Disconnect Printful?',
			description: 'Disconnect the Printful OAuth account from this merch store?',
			details,
			warning:
				'Disconnecting clears stored OAuth tokens, disables automatic Printful sync, and pauses live Printful apparel checkout until you reconnect.',
			confirmLabel: 'Disconnect Printful',
			busyLabel: 'Disconnecting…',
			focusFallback: [
				'a[href="/api/merch/partners/printful/start?recipient=main"]',
				'#settings-printful-toggle'
			]
		};
	}

	/** @param {any} method */
	function getDeleteFulfillmentConfirmSpec(method) {
		const ruleCount = method?.shipping_rules?.length ?? 0;
		/** @type {Array<{ label: string; value: string }>} */
		const details = [
			{ label: 'Method', value: cleanText(method?.name) || 'Unnamed method' },
			{ label: 'Type', value: toTitleCase(method?.method_type || 'pickup') },
			{ label: 'Base fee', value: formatCurrency(method?.base_fee_cents) },
			{ label: 'Status', value: method?.is_active ? 'Active' : 'Disabled' }
		];
		if (ruleCount > 0) {
			details.push({
				label: 'Shipping rules',
				value: `${ruleCount} ${ruleCount === 1 ? 'rule' : 'rules'}`
			});
		}
		return {
			title: 'Delete fulfillment method?',
			description: 'Permanently remove this fulfillment method from merch checkout?',
			details,
			warning:
				'This permanently deletes the fulfillment method and any attached shipping rules. This action cannot be undone.',
			confirmLabel: 'Delete Method',
			busyLabel: 'Deleting…',
			focusFallback: [
				'form[action="?/deleteFulfillment"] button[type="submit"]',
				'#settings-fulfillment-toggle'
			]
		};
	}

	/**
	 * @param {any} method
	 * @param {any} rule
	 */
	function getDeleteShippingRuleConfirmSpec(method, rule) {
		return {
			title: 'Delete shipping rule?',
			description: 'Permanently remove this tiered shipping rate rule?',
			details: [
				{ label: 'Method', value: cleanText(method?.name) || 'Shipping method' },
				{ label: 'Range', value: metricValueLabel(rule) },
				{ label: 'Metric', value: rule?.metric_type === 'subtotal' ? 'Cart value' : 'Quantity' },
				{ label: 'Rate', value: formatCurrency(rule?.rate_cents) }
			],
			warning:
				'This permanently deletes the shipping rule. Orders that matched this range will fall back to another matching rule or the base fee.',
			confirmLabel: 'Delete Rule',
			busyLabel: 'Deleting…',
			focusFallback: [
				`form[action="?/deleteShippingRule"][data-method-id="${method?.id ?? ''}"] button[type="submit"]`,
				`#rule-min-${method?.id ?? ''}`,
				'#settings-fulfillment-toggle'
			]
		};
	}

	/** @param {any} product */
	function getDeleteProductConfirmSpec(product) {
		const variantCount = product?.variants?.length ?? 0;
		return {
			title: 'Delete product?',
			description: 'Permanently delete this product and all of its variants from the catalog?',
			details: [
				{ label: 'Product', value: cleanText(product?.name) || 'Unnamed product' },
				{
					label: 'Variants',
					value: `${variantCount} ${variantCount === 1 ? 'variant' : 'variants'}`
				},
				{
					label: 'Source',
					value: product?.source_of_truth === 'printful' ? 'Printful' : 'Local'
				},
				{ label: 'Status', value: toTitleCase(product?.status || 'active') }
			],
			warning:
				'This permanently deletes the product and its variants from the store catalog. This action cannot be undone.',
			confirmLabel: 'Delete Product',
			busyLabel: 'Deleting…',
			focusFallback: [
				'[data-catalog-edit-btn]',
				'#catalog-product-search',
				'#create-product-toggle',
				'#new_product_name'
			]
		};
	}

	/**
	 * @param {any} product
	 * @param {any} variant
	 */
	function getDeleteVariantConfirmSpec(product, variant) {
		/** @type {Array<{ label: string; value: string }>} */
		const details = [
			{ label: 'Product', value: cleanText(product?.name) || 'Product' },
			{ label: 'Variant', value: cleanText(variant?.name) || 'Unnamed variant' },
			{ label: 'Price', value: formatCurrency(variant?.price_cents) }
		];
		if (cleanText(variant?.sku)) {
			details.push({ label: 'SKU', value: cleanText(variant.sku) });
		}
		return {
			title: 'Delete variant?',
			description: 'Permanently remove this variant from the product?',
			details,
			warning:
				'This permanently deletes the variant from the catalog. Customers will no longer be able to purchase this option.',
			confirmLabel: 'Delete Variant',
			busyLabel: 'Deleting…',
			focusFallback: [
				'[data-modal-delete-variant-btn]',
				`#modal-new-variant-name-${product?.id ?? ''}`,
				'[data-product-modal-close]'
			]
		};
	}

	/** @type {Record<string, string>} */
	const REFUND_REASON_LABELS = {
		requested_by_customer: 'Requested by customer',
		duplicate: 'Duplicate',
		fraudulent: 'Fraudulent'
	};

	/**
	 * @param {any} order
	 * @param {any} recoveredRefund
	 * @param {any} [input]
	 * @returns {DestructiveConfirmSpec}
	 */
	function getRefundOrderConfirmSpec(order, recoveredRefund, input) {
		const isRetry = Boolean(recoveredRefund?.pending);
		const refundableCents = remainingRefundableCents(order);
		const rawAmount = cleanText(input?.formData?.get('amount_dollars'));
		let amountDisplay = '';
		if (isRetry) {
			const pendingCents =
				Number(recoveredRefund?.amountCents || 0) > 0
					? Number(recoveredRefund.amountCents)
					: refundableCents;
			amountDisplay = `${formatCurrency(pendingCents)} (pending retry)`;
		} else if (!rawAmount) {
			amountDisplay = `${formatCurrency(refundableCents)} (full remaining balance)`;
		} else {
			const numeric = Number(rawAmount);
			if (Number.isFinite(numeric) && numeric > 0) {
				amountDisplay = formatCurrency(Math.round(numeric * 100));
			} else {
				amountDisplay = rawAmount;
			}
		}

		const rawReason = isRetry
			? cleanText(recoveredRefund?.reason)
			: cleanText(input?.formData?.get('reason'));
		const reasonLabel = rawReason ? REFUND_REASON_LABELS[rawReason] || rawReason : '';

		/** @type {Array<{ label: string; value: string }>} */
		const details = [{ label: 'Order', value: cleanText(order?.order_number) || 'Merch order' }];
		if (cleanText(order?.customer_email)) {
			details.push({ label: 'Customer', value: cleanText(order.customer_email) });
		}
		details.push({ label: 'Refund amount', value: amountDisplay });
		if (reasonLabel) {
			details.push({ label: 'Reason', value: reasonLabel });
		}

		return {
			title: isRetry ? 'Retry Stripe refund?' : 'Issue Stripe refund?',
			description: isRetry
				? 'Retry the pending Stripe refund for this order?'
				: 'Issue a Stripe refund for this order?',
			details,
			warning: isRetry
				? 'This retries the pending Stripe refund to the customer’s original payment method using the locked amount and idempotency key. Stripe refunds cannot be undone.'
				: 'This immediately executes a Stripe refund to the customer’s original payment method. Stripe refunds cannot be undone.',
			confirmLabel: isRetry ? 'Retry Refund' : 'Issue Refund',
			busyLabel: 'Refunding…',
			focusFallback: [
				`#order-refund-toggle-${order?.id ?? ''}`,
				'[data-order-refund-toggle]',
				'button[aria-pressed="true"]'
			]
		};
	}

	/** @type {any[]} */
	let newProductVariants = $state([
		{
			id: 'draft-variant-1',
			name: '',
			size: '',
			color: '',
			sku: '',
			price_dollars: ''
		}
	]);

	/** @type {Record<string, string>} */
	let methodTypeById = $state(
		untrack(() => createMethodFieldMap(data?.fulfillmentMethods ?? [], 'method_type', 'pickup'))
	);
	/** @type {Record<string, string>} */
	let rateRuleModeById = $state(
		untrack(() => createMethodFieldMap(data?.fulfillmentMethods ?? [], 'rate_rule_mode', 'flat'))
	);
	let createMethodType = $state('pickup');
	let createRateRuleMode = $state('flat');
	/** @type {Record<string, boolean>} */
	let refundOpenByOrderId = $state({});
	/** @type {Record<string, string>} */
	let refundIdempotencyKeyByOrderId = $state(
		untrack(() => ({ ...(data?.refundIdempotencyKeys ?? {}) }))
	);
	/** @type {Record<string, string>} */
	let dismissedRecoveredRefundKeyByOrderId = $state({});
	/** @type {Record<string, boolean>} */
	let refundSubmittingByOrderId = $state({});

	function createRefundIdempotencyKey() {
		if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
		return `refund-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	}

	/** @param {string} orderId */
	function getRecoveredRefund(orderId) {
		if (!orderId) return null;
		const recovered = data?.recoveredRefunds?.[orderId];
		if (!recovered) return null;
		if (
			recovered.completed &&
			dismissedRecoveredRefundKeyByOrderId[orderId] === recovered.idempotencyKey
		) {
			return null;
		}
		return recovered;
	}

	/** @param {string} orderId */
	function rotateRefundIdempotencyKey(orderId) {
		if (!orderId) return;
		refundIdempotencyKeyByOrderId = {
			...refundIdempotencyKeyByOrderId,
			[orderId]: createRefundIdempotencyKey()
		};
	}

	/** @param {string} orderId */
	function startFreshRefundRequest(orderId) {
		if (!orderId) return;
		const recovered = data?.recoveredRefunds?.[orderId];
		if (recovered?.completed && recovered?.idempotencyKey) {
			dismissedRecoveredRefundKeyByOrderId = {
				...dismissedRecoveredRefundKeyByOrderId,
				[orderId]: recovered.idempotencyKey
			};
		}
		rotateRefundIdempotencyKey(orderId);
	}

	/** @param {string} orderId */
	function handleRefundFieldEdit(orderId) {
		if (!orderId) return;
		const recovered = getRecoveredRefund(orderId);
		if (!recovered || recovered.pending) return;
		if (
			recovered.completed &&
			refundIdempotencyKeyByOrderId[orderId] === recovered.idempotencyKey
		) {
			startFreshRefundRequest(orderId);
		}
	}

	$effect(() => {
		const nextKey = buildQueryNavKey(data);
		if (nextKey === lastAppliedNavKey) return;
		lastAppliedNavKey = nextKey;
		manageTab = cleanText(data?.tab) || 'orders';
		if (data?.section === 'printful') settingsPrintfulOpen = true;
		if (data?.section === 'tax') settingsTaxOpen = true;
		if (data?.section === 'fulfillment') settingsFulfillmentOpen = true;
		orderStatusFilter = cleanText(data?.status) || 'paid';
	});

	$effect(() => {
		if (form?.error && !productModalOpen) {
			createProductOpen = true;
		}
		for (const method of data.fulfillmentMethods ?? []) {
			if (!method?.id) continue;
			if (methodTypeById[method.id] === undefined) {
				methodTypeById[method.id] = cleanText(method.method_type) || 'pickup';
			}
			if (rateRuleModeById[method.id] === undefined) {
				rateRuleModeById[method.id] = cleanText(method.rate_rule_mode) || 'flat';
			}
		}
		for (const order of data.orders ?? []) {
			if (!order?.id) continue;
			const recovered = getRecoveredRefund(order.id);
			if (recovered?.pending && recovered?.idempotencyKey) {
				if (refundIdempotencyKeyByOrderId[order.id] !== recovered.idempotencyKey) {
					refundIdempotencyKeyByOrderId[order.id] = recovered.idempotencyKey;
				}
				continue;
			}
			if (!refundIdempotencyKeyByOrderId[order.id]) {
				refundIdempotencyKeyByOrderId[order.id] =
					cleanText(data?.refundIdempotencyKeys?.[order.id]) || createRefundIdempotencyKey();
			}
		}
	});

	/** @type {Record<string, string>} */
	const updateMessages = {
		tax: 'Tax settings saved.',
		printful: 'Printful store settings saved.',
		printful_sync: 'Printful catalog synced.',
		fulfillment: 'Fulfillment methods updated.',
		products: 'Product changes saved.',
		variants: 'Variant changes saved.',
		orders: 'Order updated.',
		refund: 'Refund submitted.'
	};

	/** @type {Record<string, { marker: string, activeField: string }>} */
	const ORDER_STATUS_STYLES = {
		all: {
			marker: 'bg-primary-500',
			activeField: 'border-primary-500 bg-primary-500 text-surface-950'
		},
		paid: {
			marker: 'bg-success-500',
			activeField: 'border-success-500 bg-success-500 text-surface-950'
		},
		processing: {
			marker: 'bg-warning-500',
			activeField: 'border-warning-500 bg-warning-500 text-surface-950'
		},
		pending: {
			marker: 'bg-warning-500',
			activeField: 'border-warning-500 bg-warning-500 text-surface-950'
		},
		fulfilled: {
			marker: 'bg-success-500',
			activeField: 'border-success-500 bg-success-500 text-surface-950'
		},
		refunded: {
			marker: 'bg-tertiary-500',
			activeField: 'border-tertiary-500 bg-tertiary-500 text-surface-950'
		},
		canceled: {
			marker: 'bg-surface-400',
			activeField: 'border-surface-400 bg-surface-400 text-surface-950'
		},
		failed: {
			marker: 'bg-error-500',
			activeField: 'border-error-500 bg-error-500 text-surface-950'
		}
	};

	/** @param {string} status */
	function getOrderStatusStyle(status) {
		return (
			ORDER_STATUS_STYLES[status] ?? {
				marker: 'bg-secondary-500',
				activeField: 'border-secondary-500 bg-secondary-500 text-surface-50'
			}
		);
	}

	/** @param {any} cents */
	function formatCurrency(cents) {
		return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
			Number(cents || 0) / 100
		);
	}

	/** @param {any} value */
	function formatDate(value) {
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return '';
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
			date
		);
	}

	/** @param {any} bps */
	function flatRatePercentFromBps(bps) {
		return Number(bps || 0) / 100;
	}

	/** @param {any} rule */
	function metricValueLabel(rule) {
		if (!rule) return '';
		if (rule.metric_type === 'subtotal') {
			return `${formatCurrency(rule.min_value)}${rule.max_value === null ? '+' : ` - ${formatCurrency(rule.max_value)}`}`;
		}
		return `${rule.min_value}${rule.max_value === null ? '+' : ` - ${rule.max_value}`} items`;
	}

	/** @param {any} orderId */
	function getOrderItems(orderId) {
		return data?.orderItemsByOrderId?.get?.(orderId) || [];
	}

	/** @param {any} order */
	function canMarkOrderFulfilled(order) {
		if (!order) return false;
		const status = normalizeKey(order.status);
		const paymentStatus = normalizeKey(order.payment_status);
		const fulfillmentStatus = normalizeKey(order.fulfillment_status);
		return (
			paymentStatus === 'paid' &&
			fulfillmentStatus !== 'fulfilled' &&
			(status === 'paid' || status === 'processing')
		);
	}

	/** @param {any} order */
	function remainingRefundableCents(order) {
		return Math.max(0, Number(order?.total_cents || 0) - Number(order?.refunded_cents || 0));
	}

	/** @param {any} order */
	function canRefundOrder(order) {
		if (!order) return false;
		if (normalizeKey(order.payment_status) !== 'paid') return false;
		if (
			!cleanText(order.stripe_payment_intent_id) ||
			!cleanText(order.stripe_connected_account_id)
		) {
			return false;
		}
		if (order.refunded_cents !== undefined && order.total_cents !== undefined) {
			return remainingRefundableCents(order) > 0;
		}
		return true;
	}

	/** @param {string} orderId */
	function toggleOrderRefund(orderId) {
		refundOpenByOrderId = {
			...refundOpenByOrderId,
			[orderId]: !refundOpenByOrderId[orderId]
		};
	}

	/** @param {any} row */
	function hasAnyVariantDraftField(row) {
		return Boolean(
			cleanText(row?.name) ||
			cleanText(row?.size) ||
			cleanText(row?.color) ||
			cleanText(row?.sku) ||
			cleanText(row?.price_dollars)
		);
	}

	/** @param {any} row */
	function isVariantRowRequired(row) {
		return newProductVariants.length > 1 || hasAnyVariantDraftField(row);
	}

	function addVariantDraftRow() {
		newProductVariants = [...newProductVariants, createBlankVariantRow()];
		markFormDirty('createProduct');
	}

	/** @param {string} rowId */
	function removeVariantDraftRow(rowId) {
		newProductVariants = newProductVariants.filter((row) => row.id !== rowId);
		markFormDirty('createProduct');
	}

	/** @param {string} key */
	function markFormDirty(key) {
		if (!key || dirtyForms[key]) return;
		dirtyForms = { ...dirtyForms, [key]: true };
	}

	/** @param {string} key */
	function clearFormDirty(key) {
		if (!key || !dirtyForms[key]) return;
		const next = { ...dirtyForms };
		delete next[key];
		dirtyForms = next;
	}

	/** @param {string} key */
	function beginSavingDirtyForm(key) {
		if (!key) return;
		savingDirtyForms = { ...savingDirtyForms, [key]: (savingDirtyForms[key] ?? 0) + 1 };
	}

	/** @param {string} key */
	function endSavingDirtyForm(key) {
		if (!key || !savingDirtyForms[key]) return;
		const next = { ...savingDirtyForms };
		if (next[key] <= 1) delete next[key];
		else next[key] -= 1;
		savingDirtyForms = next;
	}

	/** @param {string} key */
	function isUnsavedForm(key) {
		return Boolean(dirtyForms[key]) && !savingDirtyForms[key];
	}

	/** @param {string[]} keysOrPrefixes */
	function clearDirtyScopes(keysOrPrefixes) {
		/** @type {Record<string, boolean>} */
		let next = dirtyForms;
		let changed = false;
		for (const key of Object.keys(dirtyForms)) {
			if (
				keysOrPrefixes.some((match) =>
					match.endsWith(':') ? key.startsWith(match) : key === match
				)
			) {
				if (!changed) {
					next = { ...dirtyForms };
					changed = true;
				}
				delete next[key];
			}
		}
		if (changed) dirtyForms = next;
	}

	function resetFulfillmentDraftSelects() {
		methodTypeById = createMethodFieldMap(data?.fulfillmentMethods ?? [], 'method_type', 'pickup');
		rateRuleModeById = createMethodFieldMap(
			data?.fulfillmentMethods ?? [],
			'rate_rule_mode',
			'flat'
		);
		createMethodType = 'pickup';
		createRateRuleMode = 'flat';
	}

	function clearFulfillmentDirty() {
		clearDirtyScopes(['createFulfillment', 'fulfillment:', 'shippingRule:']);
		resetFulfillmentDraftSelects();
	}

	function clearSettingsDirty() {
		clearDirtyScopes(['printful', 'tax', 'createFulfillment', 'fulfillment:', 'shippingRule:']);
		resetFulfillmentDraftSelects();
	}

	function clearCatalogDirty() {
		clearFormDirty('createProduct');
		newProductVariants = [createBlankVariantRow()];
	}

	function clearProductModalDirty() {
		clearDirtyScopes(['modalProduct', 'modalNewVariant', 'modalVariant:']);
	}

	const isPrintfulDirty = $derived(isUnsavedForm('printful'));
	const isTaxDirty = $derived(isUnsavedForm('tax'));
	const isFulfillmentDirty = $derived(
		Object.keys(dirtyForms).some(
			(key) =>
				isUnsavedForm(key) &&
				(key === 'createFulfillment' ||
					key.startsWith('fulfillment:') ||
					key.startsWith('shippingRule:'))
		)
	);
	const isCreateProductDirty = $derived(isUnsavedForm('createProduct'));
	const isProductModalDirty = $derived(
		productModalOpen &&
			Object.keys(dirtyForms).some(
				(key) =>
					isUnsavedForm(key) &&
					(key === 'modalProduct' || key === 'modalNewVariant' || key.startsWith('modalVariant:'))
			)
	);
	const isSettingsDirty = $derived(
		(settingsPrintfulOpen && isPrintfulDirty) ||
			(settingsTaxOpen && isTaxDirty) ||
			(settingsFulfillmentOpen && isFulfillmentDirty)
	);
	const isCatalogDirty = $derived(isCreateProductDirty);
	const hasUnsavedChanges = $derived(
		isProductModalDirty ||
			(manageTab === 'settings' && isSettingsDirty) ||
			(manageTab === 'catalog' && isCatalogDirty)
	);

	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => hasUnsavedChanges,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		const warn = (/** @type {BeforeUnloadEvent} */ event) => {
			if (!hasUnsavedChanges) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => {
			window.removeEventListener('beforeunload', warn);
		};
	});

	/**
	 * @param {string} nextTab
	 * @param {EventTarget | null} [triggerEl]
	 */
	function requestManageTab(nextTab, triggerEl = null) {
		if (!nextTab || manageTab === nextTab) return;
		const leavingSettingsDirty = manageTab === 'settings' && isSettingsDirty;
		const leavingCatalogDirty = manageTab === 'catalog' && isCatalogDirty;
		if (leavingSettingsDirty || leavingCatalogDirty) {
			openConfirmDialog({
				title: 'Discard unsaved changes?',
				description: leavingSettingsDirty
					? 'You have unsaved store settings edits. Switching tabs will discard them.'
					: 'You have unsaved new product edits. Switching tabs will discard them.',
				confirmLabel: 'Discard changes',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: triggerEl instanceof HTMLElement ? triggerEl : null,
				onConfirm: () => {
					if (leavingSettingsDirty) clearSettingsDirty();
					if (leavingCatalogDirty) clearCatalogDirty();
					manageTab = nextTab;
				}
			});
			return;
		}
		manageTab = nextTab;
	}

	/**
	 * @param {'printful' | 'tax' | 'fulfillment'} section
	 * @param {EventTarget | null} [triggerEl]
	 */
	function toggleSettingsAccordion(section, triggerEl = null) {
		if (section === 'printful') {
			if (settingsPrintfulOpen && isPrintfulDirty) {
				openConfirmDialog({
					title: 'Discard unsaved Printful changes?',
					description:
						'You have unsaved Printful settings edits. Collapsing this panel will discard them.',
					confirmLabel: 'Discard changes',
					cancelLabel: 'Keep editing',
					tone: 'warning',
					returnFocusEl: triggerEl instanceof HTMLElement ? triggerEl : null,
					onConfirm: () => {
						clearFormDirty('printful');
						settingsPrintfulOpen = false;
					}
				});
				return;
			}
			settingsPrintfulOpen = !settingsPrintfulOpen;
			return;
		}

		if (section === 'tax') {
			if (settingsTaxOpen && isTaxDirty) {
				openConfirmDialog({
					title: 'Discard unsaved tax changes?',
					description:
						'You have unsaved sales tax settings edits. Collapsing this panel will discard them.',
					confirmLabel: 'Discard changes',
					cancelLabel: 'Keep editing',
					tone: 'warning',
					returnFocusEl: triggerEl instanceof HTMLElement ? triggerEl : null,
					onConfirm: () => {
						clearFormDirty('tax');
						settingsTaxOpen = false;
					}
				});
				return;
			}
			settingsTaxOpen = !settingsTaxOpen;
			return;
		}

		if (settingsFulfillmentOpen && isFulfillmentDirty) {
			openConfirmDialog({
				title: 'Discard unsaved fulfillment changes?',
				description:
					'You have unsaved fulfillment settings edits. Collapsing this panel will discard them.',
				confirmLabel: 'Discard changes',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: triggerEl instanceof HTMLElement ? triggerEl : null,
				onConfirm: () => {
					clearFulfillmentDirty();
					settingsFulfillmentOpen = false;
				}
			});
			return;
		}
		settingsFulfillmentOpen = !settingsFulfillmentOpen;
	}

	/** @param {string | any} [dirtyKey] */
	function enhancePreserveState(dirtyKey = '') {
		const key = typeof dirtyKey === 'string' ? dirtyKey : '';
		beginSavingDirtyForm(key);
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ reset: false, navigate: false });
				if (key && result?.type === 'success') {
					clearFormDirty(key);
				}
			} finally {
				endSavingDirtyForm(key);
			}
		};
	}

	/** @param {string | any} [dirtyKey] */
	function enhanceResetOnSuccess(dirtyKey = '') {
		const key = typeof dirtyKey === 'string' ? dirtyKey : '';
		beginSavingDirtyForm(key);
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ navigate: false });
				if (key && result?.type === 'success') {
					clearFormDirty(key);
				}
			} finally {
				endSavingDirtyForm(key);
			}
		};
	}

	/** @param {string} methodId */
	function enhanceFulfillmentSave(methodId) {
		const key = `fulfillment:${methodId}`;
		beginSavingDirtyForm(key);
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ reset: false, navigate: false });
				if (result?.type === 'success') {
					clearFormDirty(`fulfillment:${methodId}`);
					const refreshed = (data.fulfillmentMethods ?? []).find((item) => item.id === methodId);
					if (refreshed) {
						methodTypeById[methodId] = cleanText(refreshed.method_type) || 'pickup';
						rateRuleModeById[methodId] = cleanText(refreshed.rate_rule_mode) || 'flat';
					}
				}
			} finally {
				endSavingDirtyForm(key);
			}
		};
	}

	/** @param {string} methodId */
	function enhanceFulfillmentDelete(methodId) {
		const savingKeys = [`fulfillment:${methodId}`, `shippingRule:${methodId}`];
		for (const key of savingKeys) beginSavingDirtyForm(key);
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ reset: false, navigate: false });
				if (result?.type === 'success') {
					clearFormDirty(`fulfillment:${methodId}`);
					clearFormDirty(`shippingRule:${methodId}`);
					const nextTypes = { ...methodTypeById };
					const nextModes = { ...rateRuleModeById };
					delete nextTypes[methodId];
					delete nextModes[methodId];
					methodTypeById = nextTypes;
					rateRuleModeById = nextModes;
				}
			} finally {
				for (const key of savingKeys) endSavingDirtyForm(key);
			}
		};
	}

	function enhanceCreateFulfillment() {
		const key = 'createFulfillment';
		beginSavingDirtyForm(key);
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ navigate: false });
				if (result?.type === 'success') {
					clearFormDirty('createFulfillment');
					createMethodType = 'pickup';
					createRateRuleMode = 'flat';
				}
			} finally {
				endSavingDirtyForm(key);
			}
		};
	}

	function enhanceCreateProduct() {
		const key = 'createProduct';
		beginSavingDirtyForm(key);
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ navigate: false });
				if (result?.type === 'success') {
					clearFormDirty('createProduct');
					newProductVariants = [createBlankVariantRow()];
				} else {
					createProductOpen = true;
				}
			} finally {
				endSavingDirtyForm(key);
			}
		};
	}

	/** @param {string} productId */
	function enhanceDeleteProduct(productId) {
		const isDeletingOpenModal = productModalId === productId;
		const savingKeys = isDeletingOpenModal
			? Object.keys(dirtyForms).filter(
					(key) =>
						key === 'modalProduct' || key === 'modalNewVariant' || key.startsWith('modalVariant:')
				)
			: [];
		for (const key of savingKeys) beginSavingDirtyForm(key);
		const currentFiltered = filteredProducts;
		const deletedIndex = currentFiltered.findIndex((product) => product.id === productId);
		const adjacentProductId =
			deletedIndex >= 0
				? cleanText(currentFiltered[deletedIndex + 1]?.id ?? currentFiltered[deletedIndex - 1]?.id)
				: '';
		const deleteFallbackSelectors = [
			...(adjacentProductId ? [`button[data-catalog-edit-product="${adjacentProductId}"]`] : []),
			...DEFAULT_PRODUCT_MODAL_FALLBACKS
		];
		if (isDeletingOpenModal) {
			productModalFallbackSelectors = deleteFallbackSelectors;
		}
		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ reset: false, navigate: false });
				if (result?.type === 'success') {
					if (productModalId === productId || isDeletingOpenModal) {
						closeProductModal(deleteFallbackSelectors, { force: true });
					}
					if ((data.products?.length ?? 0) === 0) {
						createProductOpen = true;
					}
				} else if (isDeletingOpenModal) {
					productModalFallbackSelectors = null;
				}
			} finally {
				for (const key of savingKeys) endSavingDirtyForm(key);
			}
		};
	}

	/** @param {string} orderId */
	function enhanceRefundOrder(orderId) {
		refundSubmittingByOrderId = { ...refundSubmittingByOrderId, [orderId]: true };
		return async (/** @type {any} */ { result, update }) => {
			try {
				const succeeded = result?.type === 'success';
				const isPending = Boolean(result?.data?.pending);
				await update({ reset: succeeded && !isPending, navigate: false });
				if (succeeded && !isPending) {
					startFreshRefundRequest(orderId);
					const next = { ...refundOpenByOrderId };
					delete next[orderId];
					refundOpenByOrderId = next;
				}
			} finally {
				const nextSubmitting = { ...refundSubmittingByOrderId };
				delete nextSubmitting[orderId];
				refundSubmittingByOrderId = nextSubmitting;
			}
		};
	}

	/** @param {any} input */
	function enhancePrintfulSettings({ submitter }) {
		const formAction = submitter?.getAttribute('formaction') || '';
		const actionMode = formAction.includes('syncPrintfulCatalog') ? 'sync' : 'save';
		if (actionMode === 'save') beginSavingDirtyForm('printful');
		printfulActionState = actionMode;

		return async (/** @type {any} */ { result, update }) => {
			try {
				await update({ reset: false, navigate: false });
				if (actionMode === 'save' && result?.type === 'success') {
					clearFormDirty('printful');
				}
			} finally {
				if (actionMode === 'save') endSavingDirtyForm('printful');
				printfulActionState = '';
			}
		};
	}

	/** @param {any} product */
	function getProductItemType(product) {
		return (
			cleanText(product?.metadata?.printful_product?.type) ||
			cleanText(product?.metadata?.item_type) ||
			'General'
		);
	}

	/** @param {any} product */
	function productPreviewImage(product) {
		return (
			cleanText(product?.featured_image_url) ||
			cleanText(product?.image_url) ||
			(Array.isArray(product?.images) && product.images.length ? cleanText(product.images[0]) : '')
		);
	}

	function lockProductModalScroll() {
		if (!releaseProductModalScrollLock) {
			releaseProductModalScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockProductModalScroll() {
		releaseProductModalScrollLock?.();
		releaseProductModalScrollLock = null;
	}

	/** @param {string[] | null} [fallbackSelectors] */
	function restoreProductModalFocus(fallbackSelectors = null) {
		if (!productModalFocusRestorePending) return;
		productModalFocusRestorePending = false;
		const triggerEl = productModalReturnFocusEl;
		const resolvedFallbacks =
			Array.isArray(fallbackSelectors) && fallbackSelectors.length > 0
				? fallbackSelectors
				: Array.isArray(productModalFallbackSelectors) && productModalFallbackSelectors.length > 0
					? productModalFallbackSelectors
					: DEFAULT_PRODUCT_MODAL_FALLBACKS;
		productModalReturnFocusEl = null;
		productModalFallbackSelectors = null;
		void tick().then(() => {
			restoreDialogFocus(triggerEl, resolvedFallbacks);
		});
	}

	onDestroy(() => {
		unlockProductModalScroll();
	});

	/**
	 * @param {string} productId
	 * @param {EventTarget | null} [triggerEl]
	 */
	function openProductModal(productId, triggerEl = null) {
		productModalReturnFocusEl =
			triggerEl instanceof HTMLElement
				? triggerEl
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		productModalFallbackSelectors = null;
		productModalFocusRestorePending = true;
		productModalId = cleanText(productId);
		productModalOpen = true;
	}

	/**
	 * @param {string[] | null} [fallbackSelectors]
	 * @param {{ force?: boolean; triggerEl?: EventTarget | null }} [options]
	 */
	function closeProductModal(fallbackSelectors = null, options = {}) {
		const force = options?.force === true;
		if (!force && isProductModalDirty) {
			const triggerEl =
				options?.triggerEl instanceof HTMLElement
					? options.triggerEl
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
			openConfirmDialog({
				title: 'Discard unsaved product changes?',
				description:
					'You have unsaved changes in the product editor. If you close now, your edits will be lost.',
				confirmLabel: 'Discard changes',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: triggerEl,
				onConfirm: () => {
					closeProductModal(fallbackSelectors, { force: true });
				}
			});
			return false;
		}
		clearProductModalDirty();
		productModalOpen = false;
		productModalId = '';
		if (productDialogEl?.open) {
			productDialogEl.close();
		}
		unlockProductModalScroll();
		restoreProductModalFocus(Array.isArray(fallbackSelectors) ? fallbackSelectors : null);
		return true;
	}

	/** @param {Event} event */
	function handleProductDialogCancel(event) {
		event.preventDefault();
		closeProductModal();
	}

	/** @param {MouseEvent} event */
	function handleProductDialogClick(event) {
		if (isDialogBackdropClick(event)) {
			closeProductModal();
		}
	}

	function handleProductDialogClose() {
		clearProductModalDirty();
		productModalOpen = false;
		productModalId = '';
		unlockProductModalScroll();
		restoreProductModalFocus();
	}

	const selectedProduct = $derived(
		(data.products ?? []).find((product) => product.id === productModalId) || null
	);

	// Keep the native <dialog> synchronized with productModalOpen using showModal()
	// so Escape, focus trap, inert background, scroll lock, and focus restore work cleanly.
	$effect(() => {
		if (!productDialogEl) return;
		if (productModalOpen && selectedProduct) {
			if (!productDialogEl.open) {
				lockProductModalScroll();
				try {
					productDialogEl.showModal();
				} catch (error) {
					productModalFocusRestorePending = false;
					unlockProductModalScroll();
					throw error;
				}
				if (!productDialogEl.open) {
					productModalFocusRestorePending = false;
					unlockProductModalScroll();
				}
			}
		} else if (productDialogEl.open) {
			productDialogEl.close();
		}
	});

	const productTypeOptions = $derived(
		Array.from(new Set((data.products ?? []).map((product) => getProductItemType(product))))
			.filter(Boolean)
			.sort((a, b) => a.localeCompare(b))
	);

	const filteredProducts = $derived(
		(data.products ?? []).filter((product) => {
			const name = normalizeKey(product?.name);
			const description = normalizeKey(product?.description);
			const query = normalizeKey(productQuery);
			const source = product?.source_of_truth === 'printful' ? 'printful' : 'local';
			const status = cleanText(product?.status || 'active').toLowerCase();
			const type = normalizeKey(getProductItemType(product));

			if (query && !name.includes(query) && !description.includes(query)) return false;
			if (productSourceFilter !== 'all' && source !== productSourceFilter) return false;
			if (productStatusFilter !== 'all' && status !== productStatusFilter) return false;
			if (productTypeFilter !== 'all' && type !== normalizeKey(productTypeFilter)) return false;
			return true;
		})
	);

	const orderStatusOptions = $derived.by(() => {
		const knownStatuses = [
			'pending',
			'paid',
			'processing',
			'fulfilled',
			'canceled',
			'refunded',
			'failed'
		];
		const seenStatuses = new Set(
			(data.orders ?? []).map((order) => normalizeKey(order?.status)).filter(Boolean)
		);
		for (const status of knownStatuses) seenStatuses.add(status);
		return ['all', ...Array.from(seenStatuses)];
	});

	const orderCountsByStatus = $derived.by(() => {
		const orders = data.orders ?? [];
		/** @type {Record<string, number>} */
		const counts = { all: orders.length };
		for (const status of orderStatusOptions) {
			if (status !== 'all') counts[status] = 0;
		}
		for (const order of orders) {
			const key = normalizeKey(order?.status);
			if (!key) continue;
			counts[key] = (counts[key] || 0) + 1;
		}
		return counts;
	});

	const filteredOrders = $derived(
		(data.orders ?? []).filter((order) => {
			if (orderStatusFilter === 'all') return true;
			return normalizeKey(order?.status) === orderStatusFilter;
		})
	);

	const activePrintfulStatus = $derived(
		cleanText(form?.printfulStatus) || (!form ? cleanText(data.printfulStatus) : '')
	);
	const printfulReconnectRequired = $derived.by(() => {
		if (activePrintfulStatus === 'connected') return false;
		if (data?.printfulReconnectRequired === true) return true;
		const account = data?.printfulAccount;
		if (!account) return false;
		if (account.disconnected_at) return true;
		if (account.refresh_token_expires_at) {
			const expMs = Date.parse(account.refresh_token_expires_at);
			if (Number.isFinite(expMs) && expMs <= Date.now()) return true;
		}
		return /refresh[_\s-]*token|invalid_grant|not connected for this merch store|re-?authorize/i.test(
			cleanText(account.last_error)
		);
	});
	const hasPageNotice = $derived(
		Boolean(
			form?.error ||
			form?.success ||
			(!form && data.updated && updateMessages[data.updated]) ||
			activePrintfulStatus ||
			printfulReconnectRequired
		)
	);
</script>

<svelte:head>
	<title>Merch Manager • 3 Feet Please</title>
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div
	class="manage-page bg-surface-950 text-surface-50 -mx-4 -mt-6 -mb-4 flex min-h-[calc(100dvh-var(--app-header-height))] flex-col pb-16"
>
	<AdminHero eyebrow="Merch Stand" title="Manage Merch Store">
		Create products with inline variants, configure fulfillment, control tax collection, and process
		orders without leaving your active workspace.
		{#snippet actions()}
			<div class="flex flex-wrap items-stretch gap-2">
				<div class="bg-surface-900 border-surface-700 border-2 px-4 py-2 text-left">
					<div class="text-surface-300 text-[0.65rem] font-bold tracking-[0.2em] uppercase">
						Products
					</div>
					<div class="text-xl leading-tight font-black italic tabular-nums">
						{data.products?.length ?? 0}
					</div>
				</div>
				<div class="bg-surface-900 border-surface-700 border-2 px-4 py-2 text-left">
					<div class="text-surface-300 text-[0.65rem] font-bold tracking-[0.2em] uppercase">
						Fulfillment
					</div>
					<div class="text-xl leading-tight font-black italic tabular-nums">
						{data.fulfillmentMethods?.length ?? 0}
					</div>
				</div>
				<div class="bg-surface-900 border-surface-700 border-2 px-4 py-2 text-left">
					<div class="text-surface-300 text-[0.65rem] font-bold tracking-[0.2em] uppercase">
						Orders
					</div>
					<div class="text-xl leading-tight font-black italic tabular-nums">
						{data.orders?.length ?? 0}
					</div>
				</div>
				<a href="/merch" class="btn preset-outlined-surface-500">
					<IconArrowLeft class="h-4 w-4" /> Storefront
				</a>
			</div>
		{/snippet}
	</AdminHero>

	{#if hasPageNotice}
		<div class="border-surface-800 flex flex-col gap-3 border-b-2 px-6 py-5 sm:px-10 lg:px-14">
			{#if form?.error}
				<AdminNotice tone="error" title="Action Failed">{form.error}</AdminNotice>
			{/if}

			{#if form?.success && form?.printfulStatus !== 'disconnected'}
				<AdminNotice
					tone={form?.coercedToDraft || form?.pending ? 'warning' : 'success'}
					title={form?.coercedToDraft
						? 'Saved as Draft'
						: form?.pending
							? 'Refund Pending'
							: 'Saved'}
				>
					{form.message || updateMessages[form.updated] || 'Changes saved.'}
				</AdminNotice>
			{:else if !form && data.updated && updateMessages[data.updated]}
				<AdminNotice tone="success" title="Saved">
					{updateMessages[data.updated]}
				</AdminNotice>
			{/if}

			{#if activePrintfulStatus === 'connected'}
				<AdminNotice tone="success" title="Printful Connected">
					Printful connected successfully. Catalog sync and live carrier rates are active.
				</AdminNotice>
			{:else if activePrintfulStatus === 'disconnected'}
				<AdminNotice tone="warning" title="Printful Disconnected">
					Printful disconnected from this store.
				</AdminNotice>
			{:else if activePrintfulStatus === 'error'}
				<AdminNotice tone="error" title="Printful Connection Failed">
					Printful connection failed{data.printfulReason ? `: ${data.printfulReason}` : '.'}
				</AdminNotice>
			{:else if printfulReconnectRequired}
				<AdminNotice tone="error" title="Printful Reconnection Required">
					<span class="block min-w-0 [overflow-wrap:anywhere]">
						Printful authorization has expired or disconnected. Apparel checkout is paused until an
						administrator reconnects Printful{data.printfulAccount?.last_error
							? ` (${data.printfulAccount.last_error})`
							: '.'}
					</span>
					{#snippet actions()}
						<a
							class="btn btn-sm preset-filled-primary-500 shrink-0"
							href="/api/merch/partners/printful/start?recipient=main"
						>
							Reconnect Printful
						</a>
					{/snippet}
				</AdminNotice>
			{/if}
		</div>
	{/if}

	<!-- TAB BAR -->
	<div
		class="bg-surface-900 border-surface-800 flex flex-wrap border-b-2 px-6 sm:px-10 lg:px-14"
		role="group"
		aria-label="Merch management sections"
	>
		{#each [{ key: 'orders', label: 'Orders', count: data.orders?.length ?? 0, icon: IconReceiptText }, { key: 'catalog', label: 'Catalog', count: data.products?.length ?? 0, icon: IconPackage }, { key: 'settings', label: 'Settings', count: data.fulfillmentMethods?.length ?? 0, icon: IconSettings }] as tabItem (tabItem.key)}
			{@const isTabActive = manageTab === tabItem.key}
			<button
				type="button"
				aria-pressed={isTabActive}
				onclick={(event) => requestManageTab(tabItem.key, event.currentTarget)}
				class="-mb-0.5 flex cursor-pointer items-center gap-2.5 border-b-4 px-5 py-4 text-xs font-black tracking-[0.18em] uppercase transition sm:text-sm {isTabActive
					? 'border-primary-500 text-primary-500'
					: 'text-surface-300 hover:text-surface-50 border-transparent'}"
			>
				<tabItem.icon class="h-4 w-4 shrink-0" aria-hidden="true" />
				<span>{tabItem.label}</span>
				<span
					class="px-1.5 py-0.5 text-[0.7rem] font-black italic tabular-nums {isTabActive
						? 'bg-primary-500 text-surface-950'
						: 'bg-surface-800 text-surface-300'}"
				>
					{tabItem.count}
				</span>
			</button>
		{/each}
	</div>

	<div class="flex flex-1 flex-col px-6 py-8 sm:px-10 lg:px-14">
		{#if manageTab === 'settings'}
			<!-- ================= SETTINGS ================= -->
			<div class="flex flex-col gap-6">
				<!-- PRINTFUL ACCORDION -->
				<section
					class="bg-surface-900 border-surface-800 border-t-secondary-500 border-2 border-t-4"
					aria-labelledby="settings-printful-heading"
				>
					<button
						id="settings-printful-toggle"
						type="button"
						class="hover:bg-surface-800 flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-4 text-left"
						aria-expanded={settingsPrintfulOpen}
						aria-controls={settingsPrintfulOpen ? 'settings-printful-panel' : undefined}
						onclick={(event) => toggleSettingsAccordion('printful', event.currentTarget)}
					>
						<span
							id="settings-printful-heading"
							class="flex items-center gap-2.5 text-sm font-black tracking-[0.16em] uppercase"
						>
							<IconStore class="text-primary-500 h-4 w-4 shrink-0" aria-hidden="true" />
							<span>01 Printful</span>
						</span>
						<IconChevronDown
							class="h-4 w-4 shrink-0 transition-transform {settingsPrintfulOpen
								? 'rotate-180'
								: ''}"
							aria-hidden="true"
						/>
					</button>

					{#if settingsPrintfulOpen}
						<div
							id="settings-printful-panel"
							class="border-surface-800 flex flex-col gap-5 border-t-2 p-5 sm:p-6"
						>
							<p class="text-surface-300 m-0 max-w-3xl text-sm">
								Authorize Printful with OAuth, choose the connected Printful store to mirror into
								3FP, and keep imported products synced from Printful as the source of truth.
							</p>

							<div
								class="bg-surface-950 border-surface-800 flex flex-wrap items-start justify-between gap-4 border-2 p-4"
							>
								<div class="min-w-0 flex-1 text-sm sm:min-w-[16rem]">
									<div class="flex items-center gap-2 font-black uppercase">
										<span
											class="h-2.5 w-2.5 shrink-0 {printfulReconnectRequired
												? 'bg-error-500'
												: data.printfulAccount?.connected_at &&
													  !data.printfulAccount?.disconnected_at
													? 'bg-success-500'
													: 'bg-surface-400'}"
											aria-hidden="true"
										></span>
										<span>
											{printfulReconnectRequired
												? 'Printful Reconnection Required'
												: data.printfulAccount?.connected_at &&
													  !data.printfulAccount?.disconnected_at
													? 'Printful Connected'
													: 'Printful Not Connected'}
										</span>
									</div>
									{#if data.printfulAccount?.connected_at}
										<div class="text-surface-300 mt-1 text-xs">
											Connected {formatDate(data.printfulAccount.connected_at)}
										</div>
									{/if}
									{#if data.printfulAccount?.last_refreshed_at}
										<div class="text-surface-300 mt-0.5 text-xs">
											Last token refresh {formatDate(data.printfulAccount.last_refreshed_at)}
										</div>
									{/if}
									{#if data.printfulAccount?.last_error}
										<div class="text-error-500 mt-2 text-xs font-bold [overflow-wrap:anywhere]">
											{data.printfulAccount.last_error}
										</div>
									{/if}
									{#if data.store?.printful_last_synced_at}
										<div class="text-surface-300 mt-0.5 text-xs">
											Last catalog sync {formatDate(data.store.printful_last_synced_at)}
										</div>
									{/if}
									{#if data.store?.printful_last_sync_error}
										<div class="text-error-500 mt-2 text-xs font-bold [overflow-wrap:anywhere]">
											{data.store.printful_last_sync_error}
										</div>
									{/if}
								</div>

								<div class="flex flex-wrap gap-2">
									<a
										class="btn btn-sm preset-filled-primary-500"
										href="/api/merch/partners/printful/start?recipient=main"
									>
										{data.printfulAccount?.connected_at ? 'Reconnect Printful' : 'Connect Printful'}
									</a>
									{#if data.printfulAccount?.connected_at && !data.printfulAccount?.disconnected_at}
										<form
											method="POST"
											action="?/disconnectPrintful"
											use:enhance={createConfirmedEnhance(
												getDisconnectPrintfulConfirmSpec,
												enhancePreserveState
											)}
										>
											<button class="btn btn-sm preset-outlined-error-500" type="submit">
												Disconnect
											</button>
										</form>
									{/if}
								</div>
							</div>

							{#if data.printfulAccount?.connected_at && !data.printfulAccount?.disconnected_at}
								<form
									method="POST"
									action="?/savePrintfulSettings"
									use:enhance={enhancePrintfulSettings}
									oninput={() => markFormDirty('printful')}
									onchange={() => markFormDirty('printful')}
									class="grid gap-4 md:grid-cols-2"
								>
									<div class="flex flex-col gap-2 md:col-span-2">
										<label
											class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
											for="printful_store_id"
										>
											Connected Printful Store
										</label>
										<select
											id="printful_store_id"
											name="printful_store_id"
											class="select w-full"
											required
										>
											<option value="" disabled selected={!data.store?.printful_store_id}>
												Choose a Printful store
											</option>
											{#if data.store?.printful_store_id && !(data.printfulStores ?? []).some((s) => Number(s.id) === Number(data.store.printful_store_id))}
												<option value={data.store.printful_store_id} selected>
													Printful Store #{data.store.printful_store_id}
												</option>
											{/if}
											{#each data.printfulStores ?? [] as storeChoice (storeChoice.id)}
												<option
													value={storeChoice.id}
													selected={Number(data.store?.printful_store_id || 0) ===
														Number(storeChoice.id)}
												>
													{storeChoice.name}
												</option>
											{/each}
										</select>
									</div>

									<label
										class="flex cursor-pointer items-center gap-3 text-sm font-bold select-none md:col-span-2 pointer-coarse:min-h-11"
									>
										<input
											id="printful_sync_enabled"
											type="checkbox"
											class="checkbox"
											name="printful_sync_enabled"
											value="1"
											checked={data.store?.printful_sync_enabled === true}
										/>
										<span>Keep imported products synced automatically from Printful</span>
									</label>

									<div class="flex flex-wrap gap-2 md:col-span-2">
										<button
											class="btn preset-filled-primary-500 max-w-full whitespace-normal"
											type="submit"
											disabled={printfulActionState !== ''}
										>
											{#if printfulActionState === 'save'}
												<IconLoaderCircle class="mr-2 inline h-4 w-4 motion-safe:animate-spin" />
												Saving...
											{:else}
												Save Printful Store
											{/if}
										</button>
										<button
											class="btn preset-outlined-surface-500 max-w-full whitespace-normal"
											type="submit"
											formaction="?/syncPrintfulCatalog"
											disabled={printfulActionState !== ''}
										>
											{#if printfulActionState === 'sync'}
												<IconLoaderCircle class="mr-2 inline h-4 w-4 motion-safe:animate-spin" />
												Importing / Syncing...
											{:else}
												Import / Sync Catalog
											{/if}
										</button>
									</div>

									{#if printfulActionState === 'sync'}
										<div
											class="bg-surface-950 border-surface-700 border-2 px-4 py-3 text-sm md:col-span-2"
										>
											<div class="flex items-center gap-2">
												<IconLoaderCircle
													class="text-primary-500 h-4 w-4 motion-safe:animate-spin"
												/>
												<span>Syncing products from Printful. This can take a moment.</span>
											</div>
										</div>
									{/if}
								</form>
							{/if}
						</div>
					{/if}
				</section>

				<!-- SALES TAX ACCORDION -->
				<section
					class="bg-surface-900 border-surface-800 border-t-primary-500 border-2 border-t-4"
					aria-labelledby="settings-tax-heading"
				>
					<button
						type="button"
						class="hover:bg-surface-800 flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-4 text-left"
						aria-expanded={settingsTaxOpen}
						aria-controls={settingsTaxOpen ? 'settings-tax-panel' : undefined}
						onclick={(event) => toggleSettingsAccordion('tax', event.currentTarget)}
					>
						<span
							id="settings-tax-heading"
							class="flex items-center gap-2.5 text-sm font-black tracking-[0.16em] uppercase"
						>
							<IconSettings class="text-primary-500 h-4 w-4 shrink-0" aria-hidden="true" />
							<span>02 Sales Tax Settings</span>
						</span>
						<IconChevronDown
							class="h-4 w-4 shrink-0 transition-transform {settingsTaxOpen ? 'rotate-180' : ''}"
							aria-hidden="true"
						/>
					</button>

					{#if settingsTaxOpen}
						<div id="settings-tax-panel" class="border-surface-800 border-t-2 p-5 sm:p-6">
							<form
								method="POST"
								action="?/saveTax"
								use:enhance={() => enhancePreserveState('tax')}
								oninput={() => markFormDirty('tax')}
								onchange={() => markFormDirty('tax')}
								class="flex flex-col gap-4"
							>
								<input type="hidden" name="store_id" value={data.store.id} />
								<div class="grid gap-4 md:grid-cols-2">
									<div class="flex flex-col gap-2">
										<label
											class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
											for="tax_mode"
										>
											Mode
										</label>
										<select id="tax_mode" name="mode" class="select w-full">
											<option value="none" selected={data.taxSettings?.mode !== 'flat_rate'}>
												Do Not Collect
											</option>
											<option value="flat_rate" selected={data.taxSettings?.mode === 'flat_rate'}>
												Collect Flat Rate
											</option>
										</select>
									</div>

									<div class="flex flex-col gap-2">
										<label
											class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
											for="flat_rate_percent"
										>
											Flat Rate Percent
										</label>
										<input
											id="flat_rate_percent"
											name="flat_rate_percent"
											type="number"
											step="0.01"
											min="0"
											max="25"
											class="input w-full"
											value={flatRatePercentFromBps(data.taxSettings?.flat_rate_bps)}
										/>
									</div>

									<div class="flex flex-col gap-2 md:col-span-2">
										<label
											class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
											for="tax_notes"
										>
											Notes
										</label>
										<textarea id="tax_notes" name="notes" class="textarea w-full" rows="3"
											>{data.taxSettings?.notes || ''}</textarea
										>
									</div>
								</div>

								<div>
									<button class="btn preset-filled-primary-500" type="submit">
										Save Tax Settings
									</button>
								</div>
							</form>
						</div>
					{/if}
				</section>

				<!-- FULFILLMENT METHODS ACCORDION -->
				<section
					class="bg-surface-900 border-surface-800 border-t-tertiary-500 border-2 border-t-4"
					aria-labelledby="settings-fulfillment-heading"
				>
					<button
						id="settings-fulfillment-toggle"
						type="button"
						class="hover:bg-surface-800 flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-4 text-left"
						aria-expanded={settingsFulfillmentOpen}
						aria-controls={settingsFulfillmentOpen ? 'settings-fulfillment-panel' : undefined}
						onclick={(event) => toggleSettingsAccordion('fulfillment', event.currentTarget)}
					>
						<span
							id="settings-fulfillment-heading"
							class="flex items-center gap-2.5 text-sm font-black tracking-[0.16em] uppercase"
						>
							<IconTruck class="text-primary-500 h-4 w-4 shrink-0" aria-hidden="true" />
							<span>03 Fulfillment Methods</span>
						</span>
						<IconChevronDown
							class="h-4 w-4 shrink-0 transition-transform {settingsFulfillmentOpen
								? 'rotate-180'
								: ''}"
							aria-hidden="true"
						/>
					</button>

					{#if settingsFulfillmentOpen}
						<div
							id="settings-fulfillment-panel"
							class="border-surface-800 flex flex-col gap-6 border-t-2 p-5 sm:p-6"
						>
							<p class="text-surface-300 m-0 max-w-3xl text-sm">
								For shipping methods, define United States flat rates or vary shipping fees by item
								count or cart subtotal.
							</p>

							{#if (data.fulfillmentMethods?.length ?? 0) === 0}
								<p class="text-surface-300 m-0 text-sm">No fulfillment methods configured yet.</p>
							{:else}
								<div class="flex flex-col gap-4">
									{#each data.fulfillmentMethods as method (method.id)}
										{@const boundMethodType =
											methodTypeById[method.id] ?? method.method_type ?? 'pickup'}
										{@const boundRateMode =
											rateRuleModeById[method.id] ?? method.rate_rule_mode ?? 'flat'}
										{@const savedRateMode = cleanText(method.rate_rule_mode) || 'flat'}
										{@const savedMethodType = cleanText(method.method_type) || 'pickup'}
										{@const modeNeedsSave =
											boundMethodType !== savedMethodType || boundRateMode !== savedRateMode}
										<div class="bg-surface-950 border-surface-800 flex flex-col gap-4 border-2 p-4">
											<div
												class="border-surface-800 flex flex-wrap items-center justify-between gap-2 border-b pb-3"
											>
												<div class="flex items-center gap-2.5">
													<span
														class="h-2.5 w-2.5 shrink-0 {method.is_active
															? 'bg-success-500'
															: 'bg-surface-400'}"
														aria-hidden="true"
													></span>
													<h3 class="m-0 text-base">{method.name}</h3>
													<span
														class="px-2 py-0.5 text-[0.65rem] font-black tracking-[0.16em] uppercase {method.is_active
															? 'bg-success-500 text-surface-950'
															: 'bg-surface-800 text-surface-300'}"
													>
														{method.is_active ? 'Active' : 'Disabled'}
													</span>
												</div>

												<!-- Standalone quick actions outside saveFulfillment so is_active never collides -->
												<div class="flex flex-wrap items-center gap-2">
													<form
														method="POST"
														action="?/toggleFulfillment"
														use:enhance={enhancePreserveState}
													>
														<input type="hidden" name="method_id" value={method.id} />
														<input
															type="hidden"
															name="is_active"
															value={method.is_active ? '0' : '1'}
														/>
														<button class="btn btn-sm preset-outlined-surface-500" type="submit">
															{method.is_active ? 'Disable' : 'Enable'}
														</button>
													</form>

													<form
														method="POST"
														action="?/deleteFulfillment"
														use:enhance={createConfirmedEnhance(
															() => getDeleteFulfillmentConfirmSpec(method),
															() => enhanceFulfillmentDelete(method.id)
														)}
													>
														<input type="hidden" name="method_id" value={method.id} />
														<button class="btn btn-sm preset-filled-error-500" type="submit">
															Delete
														</button>
													</form>
												</div>
											</div>

											<form
												method="POST"
												action="?/saveFulfillment"
												use:enhance={() => enhanceFulfillmentSave(method.id)}
												oninput={() => markFormDirty(`fulfillment:${method.id}`)}
												onchange={() => markFormDirty(`fulfillment:${method.id}`)}
												class="grid gap-4 md:grid-cols-2"
											>
												<input type="hidden" name="method_id" value={method.id} />
												<div class="flex flex-col gap-2">
													<label
														class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														for={`method-name-${method.id}`}
													>
														Name
													</label>
													<input
														id={`method-name-${method.id}`}
														name="name"
														class="input w-full"
														value={method.name}
														required
													/>
												</div>

												<div class="flex flex-col gap-2">
													<label
														class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														for={`method-type-${method.id}`}
													>
														Type
													</label>
													<select
														id={`method-type-${method.id}`}
														name="method_type"
														class="select w-full"
														bind:value={methodTypeById[method.id]}
													>
														<option value="pickup">Pickup</option>
														<option value="delivery">Delivery</option>
														<option value="shipping">Shipping</option>
													</select>
												</div>

												<div class="flex flex-col gap-2">
													<label
														class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														for={`method-fee-${method.id}`}
													>
														Base Fee (USD)
													</label>
													<input
														id={`method-fee-${method.id}`}
														name="base_fee_dollars"
														type="number"
														min="0"
														step="0.01"
														class="input w-full"
														value={Number(method.base_fee_cents || 0) / 100}
													/>
												</div>

												<div class="flex flex-col gap-2">
													<label
														class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														for={`method-speed-${method.id}`}
													>
														Shipping Speed Label
													</label>
													<input
														id={`method-speed-${method.id}`}
														name="shipping_speed_label"
														class="input w-full"
														value={method.shipping_speed_label || ''}
														placeholder="Standard (3-5 business days)"
													/>
												</div>

												<div class="flex flex-col gap-2">
													<label
														class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														for={`method-rule-mode-${method.id}`}
													>
														Shipping Rule Mode
													</label>
													<select
														id={`method-rule-mode-${method.id}`}
														name="rate_rule_mode"
														class="select w-full"
														bind:value={rateRuleModeById[method.id]}
													>
														<option value="flat">Flat Rate</option>
														<option value="quantity">By Item Count</option>
														<option value="subtotal">By Cart Value</option>
													</select>
												</div>

												<div class="grid grid-cols-1 items-end gap-3 pb-1 sm:grid-cols-2">
													<label
														class="flex cursor-pointer items-center gap-2.5 text-sm font-bold pointer-coarse:min-h-11"
													>
														<input
															type="checkbox"
															class="checkbox"
															name="requires_address"
															value="1"
															checked={method.requires_address === true}
														/>
														<span>Requires address</span>
													</label>
													<label
														class="flex cursor-pointer items-center gap-2.5 text-sm font-bold pointer-coarse:min-h-11"
													>
														<input
															type="checkbox"
															class="checkbox"
															name="is_active"
															value="1"
															checked={method.is_active === true}
														/>
														<span>Active</span>
													</label>
												</div>

												<div class="flex flex-col gap-2 md:col-span-2">
													<label
														class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
														for={`method-desc-${method.id}`}
													>
														Description
													</label>
													<textarea
														id={`method-desc-${method.id}`}
														name="description"
														class="textarea w-full"
														rows="2">{method.description || ''}</textarea
													>
												</div>

												<div class="md:col-span-2">
													<button class="btn btn-sm preset-filled-primary-500" type="submit">
														Save Method
													</button>
												</div>
											</form>

											{#if boundMethodType === 'shipping' && boundRateMode !== 'flat'}
												<div
													class="bg-surface-900 border-surface-800 border-t-secondary-500 flex flex-col gap-3 border-2 border-t-4 p-4"
												>
													<div class="flex flex-wrap items-center justify-between gap-2">
														<h4 class="m-0 text-xs font-black tracking-[0.18em] uppercase">
															Shipping Rules ({boundRateMode === 'subtotal'
																? 'By Cart Value'
																: 'By Item Count'})
														</h4>
													</div>

													{#if (method.shipping_rules?.length ?? 0) > 0}
														<div class="flex flex-col gap-2">
															{#each method.shipping_rules as rule (rule.id)}
																<div
																	class="bg-surface-950 border-surface-800 flex flex-wrap items-center justify-between gap-2 border px-3 py-2 text-sm"
																>
																	<div>
																		<div class="font-bold">{metricValueLabel(rule)}</div>
																		<div class="text-surface-300 text-xs">
																			{rule.metric_type === 'subtotal' ? 'Cart value' : 'Quantity'} ·
																			{formatCurrency(rule.rate_cents)}
																		</div>
																	</div>
																	<form
																		method="POST"
																		action="?/deleteShippingRule"
																		data-method-id={method.id}
																		use:enhance={createConfirmedEnhance(
																			() => getDeleteShippingRuleConfirmSpec(method, rule),
																			enhancePreserveState
																		)}
																	>
																		<input type="hidden" name="rule_id" value={rule.id} />
																		<button
																			class="btn btn-sm preset-filled-error-500"
																			type="submit"
																		>
																			Delete
																		</button>
																	</form>
																</div>
															{/each}
														</div>
													{:else}
														<p class="text-surface-300 m-0 text-xs">
															No shipping rules yet. Base fee will be used until a rule matches.
														</p>
													{/if}

													{#if modeNeedsSave}
														<p class="text-primary-500 m-0 text-xs font-bold">
															Click Save Method above to persist the new rule mode before adding
															shipping rules.
														</p>
													{/if}

													<form
														method="POST"
														action="?/saveShippingRule"
														use:enhance={() => enhanceResetOnSuccess(`shippingRule:${method.id}`)}
														oninput={() => markFormDirty(`shippingRule:${method.id}`)}
														onchange={() => markFormDirty(`shippingRule:${method.id}`)}
														class="grid gap-3 md:grid-cols-4"
													>
														<input type="hidden" name="fulfillment_method_id" value={method.id} />
														<input type="hidden" name="metric_type" value={boundRateMode} />
														<div class="flex flex-col gap-1.5">
															<label
																class="text-surface-300 text-xs font-bold tracking-[0.16em] uppercase"
																for={`rule-min-${method.id}`}
															>
																{boundRateMode === 'subtotal'
																	? 'Min Order Value (USD)'
																	: 'Min Items'}
															</label>
															<input
																id={`rule-min-${method.id}`}
																name="min_value"
																class="input w-full"
																type="number"
																min="0"
																step={boundRateMode === 'subtotal' ? '0.01' : '1'}
																required
															/>
														</div>

														<div class="flex flex-col gap-1.5">
															<label
																class="text-surface-300 text-xs font-bold tracking-[0.16em] uppercase"
																for={`rule-max-${method.id}`}
															>
																{boundRateMode === 'subtotal'
																	? 'Max Order Value (USD)'
																	: 'Max Items'}
															</label>
															<input
																id={`rule-max-${method.id}`}
																name="max_value"
																class="input w-full"
																type="number"
																min="0"
																step={boundRateMode === 'subtotal' ? '0.01' : '1'}
																placeholder="Blank = no max"
															/>
														</div>

														<div class="flex flex-col gap-1.5">
															<label
																class="text-surface-300 text-xs font-bold tracking-[0.16em] uppercase"
																for={`rule-rate-${method.id}`}
															>
																Rate (USD)
															</label>
															<input
																id={`rule-rate-${method.id}`}
																name="rate_dollars"
																class="input w-full"
																type="number"
																min="0"
																step="0.01"
																required
															/>
														</div>

														<div class="flex flex-col gap-1.5">
															<label
																class="text-surface-300 text-xs font-bold tracking-[0.16em] uppercase"
																for={`rule-order-${method.id}`}
															>
																Sort Order
															</label>
															<input
																id={`rule-order-${method.id}`}
																name="sort_order"
																class="input w-full"
																type="number"
																min="0"
																step="1"
																value="0"
															/>
														</div>

														<div class="md:col-span-4">
															<button
																class="btn btn-sm preset-filled-primary-500"
																type="submit"
																disabled={modeNeedsSave}
															>
																Add Shipping Rule
															</button>
														</div>
													</form>
												</div>
											{/if}
										</div>
									{/each}
								</div>
							{/if}

							<!-- CREATE NEW FULFILLMENT METHOD -->
							<form
								method="POST"
								action="?/createFulfillment"
								use:enhance={enhanceCreateFulfillment}
								oninput={() => markFormDirty('createFulfillment')}
								onchange={() => markFormDirty('createFulfillment')}
								class="bg-surface-950 border-surface-800 border-t-primary-500 grid gap-4 border-2 border-t-4 p-5 md:grid-cols-2"
							>
								<input type="hidden" name="store_id" value={data.store.id} />
								<div class="md:col-span-2">
									<h3 class="m-0 text-base">Add Fulfillment Method</h3>
								</div>

								<div class="flex flex-col gap-2">
									<label
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
										for="fulfillment_name"
									>
										Name
									</label>
									<input id="fulfillment_name" name="name" class="input w-full" required />
								</div>

								<div class="flex flex-col gap-2">
									<label
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
										for="fulfillment_type"
									>
										Type
									</label>
									<select
										id="fulfillment_type"
										name="method_type"
										class="select w-full"
										bind:value={createMethodType}
									>
										<option value="pickup">Pickup</option>
										<option value="delivery">Delivery</option>
										<option value="shipping">Shipping</option>
									</select>
								</div>

								<div class="flex flex-col gap-2">
									<label
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
										for="fulfillment_fee"
									>
										Base Fee (USD)
									</label>
									<input
										id="fulfillment_fee"
										name="base_fee_dollars"
										type="number"
										min="0"
										step="0.01"
										class="input w-full"
										value="0"
									/>
								</div>

								<div class="flex items-end pb-1">
									<label
										class="flex cursor-pointer items-center gap-2.5 text-sm font-bold pointer-coarse:min-h-11"
									>
										<input type="checkbox" class="checkbox" name="requires_address" value="1" />
										<span>Requires shipping address</span>
									</label>
								</div>

								<div class="flex flex-col gap-2">
									<label
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
										for="fulfillment_speed"
									>
										Shipping Speed Label
									</label>
									<input
										id="fulfillment_speed"
										name="shipping_speed_label"
										class="input w-full"
										placeholder="Standard (3-5 business days)"
									/>
								</div>

								<div class="flex flex-col gap-2">
									<label
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
										for="fulfillment_rule_mode"
									>
										Shipping Rule Mode
									</label>
									<select
										id="fulfillment_rule_mode"
										name="rate_rule_mode"
										class="select w-full"
										bind:value={createRateRuleMode}
									>
										<option value="flat">Flat Rate</option>
										<option value="quantity">By Item Count</option>
										<option value="subtotal">By Cart Value</option>
									</select>
								</div>

								<div class="flex flex-col gap-2 md:col-span-2">
									<label
										class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
										for="fulfillment_desc"
									>
										Description
									</label>
									<textarea
										id="fulfillment_desc"
										name="description"
										class="textarea w-full"
										rows="2"></textarea>
								</div>

								<div class="md:col-span-2">
									<button
										class="btn preset-filled-primary-500 max-w-full whitespace-normal"
										type="submit"
									>
										Add Fulfillment Method
									</button>
								</div>
							</form>
						</div>
					{/if}
				</section>
			</div>
		{:else if manageTab === 'catalog'}
			<!-- ================= CATALOG ================= -->
			<div class="flex flex-col gap-8">
				<!-- CREATE PRODUCT WITH INLINE VARIANTS -->
				<section
					class="bg-surface-900 border-surface-800 border-t-primary-500 border-2 border-t-4"
					aria-labelledby="create-product-heading"
				>
					<button
						id="create-product-toggle"
						type="button"
						class="hover:bg-surface-800 flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-4 text-left"
						aria-expanded={createProductOpen}
						aria-controls="create-product-form"
						onclick={() => (createProductOpen = !createProductOpen)}
					>
						<span
							id="create-product-heading"
							class="flex items-center gap-2.5 text-sm font-black tracking-[0.16em] uppercase"
						>
							<IconPackage class="text-primary-500 h-4 w-4 shrink-0" aria-hidden="true" />
							<span>01 Create Product</span>
						</span>
						<IconChevronDown
							class="h-4 w-4 shrink-0 transition-transform {createProductOpen ? 'rotate-180' : ''}"
							aria-hidden="true"
						/>
					</button>

					<form
						id="create-product-form"
						method="POST"
						action="?/saveProduct"
						enctype="multipart/form-data"
						use:enhance={enhanceCreateProduct}
						oninput={() => markFormDirty('createProduct')}
						onchange={() => markFormDirty('createProduct')}
						hidden={!createProductOpen}
						class="border-surface-800 {createProductOpen
							? 'flex'
							: 'hidden'} flex-col gap-6 border-t-2 p-5 sm:p-6"
					>
						<p class="text-surface-300 m-0 text-xs font-bold tracking-[0.16em] uppercase">
							Zero-variant products save as draft automatically
						</p>

						<input type="hidden" name="store_id" value={data.store.id} />

						<div class="grid gap-4 md:grid-cols-2">
							<div class="flex flex-col gap-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="new_product_name"
								>
									New Product Name
								</label>
								<input id="new_product_name" name="name" class="input w-full" required />
							</div>

							<div class="flex flex-col gap-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="new_product_image"
								>
									Product Image
								</label>
								<input
									id="new_product_image"
									name="image_file"
									type="file"
									accept="image/jpeg,image/png,image/webp,image/gif"
									class="input w-full"
								/>
							</div>

							<div class="flex flex-col gap-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="new_product_partner"
								>
									Default Partner
								</label>
								<select id="new_product_partner" name="default_partner" class="select w-full">
									<option value="manual">Manual / Internal</option>
									<option value="printful">Printful</option>
								</select>
							</div>

							<div class="flex flex-col gap-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="new_product_status"
								>
									Status
								</label>
								<select id="new_product_status" name="status" class="select w-full">
									<option value="active">Active</option>
									<option value="draft">Draft</option>
									<option value="archived">Archived</option>
								</select>
							</div>

							<div class="flex flex-col gap-2 md:col-span-2">
								<label
									class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
									for="new_product_desc"
								>
									Description
								</label>
								<textarea id="new_product_desc" name="description" class="textarea w-full" rows="2"
								></textarea>
							</div>
						</div>

						<!-- INLINE REPEATABLE VARIANT ROWS -->
						<div class="bg-surface-950 border-surface-800 flex flex-col gap-4 border-2 p-4">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div>
									<h3 class="m-0 text-sm font-black tracking-[0.16em] uppercase">
										Inline Variants ({newProductVariants.length})
									</h3>
									<p class="text-surface-300 m-0 mt-1 text-xs">
										Add sizes, colors, SKUs, and prices now to publish in a single submission.
									</p>
								</div>
								<button
									type="button"
									class="btn btn-sm preset-outlined-surface-500"
									onclick={addVariantDraftRow}
								>
									<IconPlus class="h-4 w-4" /> Add Variant Row
								</button>
							</div>

							{#if newProductVariants.length === 0}
								<p class="text-surface-300 m-0 text-xs">
									No variant rows added. This product will be saved as Draft until a priced variant
									is added.
								</p>
							{:else}
								<div class="flex flex-col gap-3">
									{#each newProductVariants as variantRow, rowIndex (variantRow.id)}
										{@const rowRequired = isVariantRowRequired(variantRow)}
										<div
											class="bg-surface-900 border-surface-800 grid grid-cols-1 items-end gap-3 border p-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,0.9fr)_auto]"
										>
											<div class="flex flex-col gap-1.5 sm:col-span-2 lg:col-span-1">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`create-variant-name-${variantRow.id}`}
												>
													Variant Name {rowIndex + 1}
												</label>
												<input
													id={`create-variant-name-${variantRow.id}`}
													name="variant_name"
													class="input w-full"
													placeholder="e.g. Small / Lemon"
													bind:value={variantRow.name}
													required={rowRequired}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`create-variant-size-${variantRow.id}`}
												>
													Size
												</label>
												<input
													id={`create-variant-size-${variantRow.id}`}
													name="variant_size"
													class="input w-full"
													placeholder="S, M, L..."
													bind:value={variantRow.size}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`create-variant-color-${variantRow.id}`}
												>
													Color
												</label>
												<input
													id={`create-variant-color-${variantRow.id}`}
													name="variant_color"
													class="input w-full"
													placeholder="Hi-Vis"
													bind:value={variantRow.color}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`create-variant-sku-${variantRow.id}`}
												>
													SKU
												</label>
												<input
													id={`create-variant-sku-${variantRow.id}`}
													name="variant_sku"
													class="input w-full"
													placeholder="3FP-TEE-S"
													bind:value={variantRow.sku}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`create-variant-price-${variantRow.id}`}
												>
													Price (USD)
												</label>
												<input
													id={`create-variant-price-${variantRow.id}`}
													name="variant_price_dollars"
													type="number"
													min="0.5"
													step="0.01"
													class="input w-full"
													placeholder="28.00"
													bind:value={variantRow.price_dollars}
													required={rowRequired}
												/>
											</div>

											<button
												type="button"
												class="btn btn-sm preset-outlined-error-500 justify-self-start sm:col-span-2 lg:col-span-1 lg:justify-self-auto"
												aria-label={`Remove variant row ${rowIndex + 1}`}
												onclick={() => removeVariantDraftRow(variantRow.id)}
											>
												<IconTrash2 class="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> Remove
											</button>
										</div>
									{/each}
								</div>
							{/if}
						</div>

						<div>
							<button class="btn preset-filled-primary-500 px-7 py-4" type="submit">
								Create Product
							</button>
						</div>
					</form>
				</section>

				<!-- EXISTING CATALOG LISTING -->
				<section class="flex flex-col gap-5" aria-labelledby="catalog-products-heading">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<h2 id="catalog-products-heading" class="m-0 text-2xl">
							02 Catalog ({data.products?.length ?? 0})
						</h2>
					</div>

					{#if (data.products?.length ?? 0) === 0}
						<p class="text-surface-300 m-0 text-sm">No products created yet.</p>
					{:else}
						<div class="bg-surface-900 border-surface-800 border-2 p-4">
							<div class="grid gap-4 md:grid-cols-4">
								<label class="flex flex-col gap-1.5 md:col-span-2">
									<span class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase">
										Search by Name
									</span>
									<div class="relative">
										<IconSearch
											class="text-surface-300 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
										/>
										<input
											id="catalog-product-search"
											class="input w-full pl-9"
											placeholder="Search products..."
											bind:value={productQuery}
										/>
									</div>
								</label>

								<label class="flex flex-col gap-1.5">
									<span class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase">
										Source
									</span>
									<select class="select w-full" bind:value={productSourceFilter}>
										<option value="all">All sources</option>
										<option value="local">Local</option>
										<option value="printful">Printful</option>
									</select>
								</label>

								<label class="flex flex-col gap-1.5">
									<span class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase">
										Status
									</span>
									<select class="select w-full" bind:value={productStatusFilter}>
										<option value="all">All statuses</option>
										<option value="active">Active</option>
										<option value="draft">Draft</option>
										<option value="archived">Archived</option>
									</select>
								</label>

								<label class="flex flex-col gap-1.5 md:col-span-2">
									<span class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase">
										Item Type
									</span>
									<select class="select w-full" bind:value={productTypeFilter}>
										<option value="all">All item types</option>
										{#each productTypeOptions as option (option)}
											<option value={option}>{option}</option>
										{/each}
									</select>
								</label>

								<div
									class="text-surface-300 flex items-end justify-end text-xs font-bold tracking-[0.14em] uppercase md:col-span-2"
								>
									Showing {filteredProducts.length} of {data.products.length} products
								</div>
							</div>
						</div>

						{#if filteredProducts.length === 0}
							<p class="text-surface-300 m-0 text-sm">No products match the current filters.</p>
						{:else}
							<div class="border-surface-800 overflow-hidden border-t-2 border-r-2">
								<div class="-ml-0.5 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3">
									{#each filteredProducts as product, index (product.id)}
										{@const statusKey = cleanText(product.status || 'active').toLowerCase()}
										<article
											class="bg-surface-950 border-surface-800 flex min-w-0 flex-col justify-between border-b-2 border-l-2"
										>
											<div
												class="border-surface-800 flex items-center justify-between gap-2 border-b px-4 py-2.5"
											>
												<span
													class="text-tertiary-500 text-lg leading-none font-black italic tabular-nums"
												>
													{String(index + 1).padStart(2, '0')}
												</span>
												<span
													class="px-2 py-0.5 text-[0.65rem] font-black tracking-[0.16em] uppercase {statusKey ===
													'active'
														? 'bg-success-500 text-surface-950'
														: statusKey === 'draft'
															? 'bg-warning-500 text-surface-950'
															: 'bg-surface-700 text-surface-50'}"
												>
													{statusKey}
												</span>
											</div>

											<div class="bg-surface-900 border-surface-800 aspect-square border-b">
												{#if productPreviewImage(product)}
													<img
														src={productPreviewImage(product)}
														alt={product.name}
														class="h-full w-full object-cover"
													/>
												{:else}
													<div class="text-surface-300 grid h-full w-full place-items-center">
														<IconPackage class="h-8 w-8" />
													</div>
												{/if}
											</div>

											<div class="flex min-w-0 flex-1 flex-col justify-between gap-4 p-4">
												<div class="min-w-0">
													<h3 class="m-0 truncate text-base">{product.name}</h3>
													<div class="mt-2 flex flex-wrap gap-1.5 text-[0.68rem] font-bold">
														<span class="bg-surface-800 text-surface-50 px-2 py-0.5 uppercase">
															{product.source_of_truth === 'printful' ? 'Printful' : 'Local'}
														</span>
														<span class="bg-surface-800 text-surface-300 px-2 py-0.5 uppercase">
															{getProductItemType(product)}
														</span>
														<span
															class="px-2 py-0.5 uppercase {(product.variants?.length ?? 0) > 0
																? 'bg-primary-500 text-surface-950 font-black'
																: 'bg-warning-500 text-surface-950 font-black'}"
														>
															{product.variants?.length ?? 0} variants
														</span>
													</div>
												</div>

												<div class="flex flex-wrap items-center justify-between gap-2">
													<button
														type="button"
														data-catalog-edit-btn
														class="btn btn-sm preset-outlined-surface-500"
														data-catalog-edit-product={product.id}
														onclick={(event) => openProductModal(product.id, event.currentTarget)}
													>
														<IconPencil class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
														Edit<span class="sr-only">, {product.name}</span>
													</button>
													<form
														method="POST"
														action="?/deleteProduct"
														use:enhance={createConfirmedEnhance(
															() => getDeleteProductConfirmSpec(product),
															() => enhanceDeleteProduct(product.id)
														)}
													>
														<input type="hidden" name="product_id" value={product.id} />
														<button class="btn btn-sm preset-filled-error-500" type="submit">
															Delete<span class="sr-only">, {product.name}</span>
														</button>
													</form>
												</div>
											</div>
										</article>
									{/each}
								</div>
							</div>
						{/if}
					{/if}
				</section>
			</div>
		{:else}
			<!-- ================= ORDERS ================= -->
			<section class="flex flex-col gap-6" aria-labelledby="recent-orders-heading">
				<div class="flex flex-wrap items-center justify-between gap-3">
					<div class="flex items-center gap-2.5">
						<IconReceiptText class="text-primary-500 h-5 w-5 shrink-0" aria-hidden="true" />
						<h2 id="recent-orders-heading" class="m-0 text-2xl">Recent Orders</h2>
					</div>
				</div>

				{#if (data.orders?.length ?? 0) === 0}
					<p class="text-surface-300 m-0 text-sm">No orders yet.</p>
				{:else}
					<!-- SQUARE STATUS FILTER BAND WITH MARKERS & COUNTS -->
					<div
						class="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center"
						role="group"
						aria-label="Order status"
					>
						{#each orderStatusOptions as status (status)}
							{@const isActive = orderStatusFilter === status}
							{@const statusStyle = getOrderStatusStyle(status)}
							{@const statusCount = orderCountsByStatus[status] ?? 0}
							<button
								type="button"
								aria-pressed={isActive}
								onclick={() => (orderStatusFilter = status)}
								class="inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1.5 border-2 px-2.5 py-2 text-xs font-black tracking-[0.06em] uppercase transition sm:min-h-0 sm:min-w-0 sm:gap-2.5 sm:px-3.5 sm:tracking-[0.16em] pointer-coarse:min-h-11 pointer-coarse:min-w-11 {isActive
									? statusStyle.activeField
									: 'bg-surface-900 text-surface-50 border-surface-500 hover:border-primary-500 hover:bg-surface-800'}"
							>
								<span
									class="{isActive ? 'bg-surface-950' : statusStyle.marker} h-2.5 w-2.5 shrink-0"
									aria-hidden="true"
								></span>
								<span class="min-w-0 truncate"
									>{status === 'all' ? 'All' : toTitleCase(status)}</span
								>
								<span class="ml-auto font-black italic tabular-nums sm:ml-0">{statusCount}</span>
							</button>
						{/each}
					</div>

					{#if filteredOrders.length === 0}
						<div class="bg-surface-900 border-surface-800 border-2 px-4 py-4 text-sm">
							No orders with status &quot;{toTitleCase(orderStatusFilter)}&quot;.
						</div>
					{:else}
						<div class="flex flex-col gap-4">
							{#each filteredOrders as order (order.id)}
								{@const eligibleToFulfill = canMarkOrderFulfilled(order)}
								{@const eligibleToRefund = canRefundOrder(order)}
								{@const recoveredRefund = getRecoveredRefund(order.id)}
								{@const isRefundExpanded = Boolean(
									refundOpenByOrderId[order.id] || recoveredRefund?.pending
								)}
								<article
									class="bg-surface-900 border-surface-800 border-t-secondary-500 flex flex-col gap-4 border-2 border-t-4 p-5"
								>
									<div class="flex flex-wrap items-start justify-between gap-3">
										<div class="max-w-full min-w-0">
											<h3 class="m-0 text-lg">{order.order_number}</h3>
											<p class="text-surface-300 m-0 mt-1 text-xs [overflow-wrap:anywhere]">
												{formatDate(order.created_at)} · {order.customer_email}
											</p>
											<div class="mt-2 flex flex-wrap gap-1.5 text-[0.68rem] font-black uppercase">
												<span class="bg-surface-800 text-surface-50 px-2 py-0.5">
													Status: {order.status}
												</span>
												<span
													class="px-2 py-0.5 {order.payment_status === 'paid'
														? 'bg-success-500 text-surface-950'
														: order.payment_status === 'refunded'
															? 'bg-tertiary-500 text-surface-950'
															: 'bg-surface-800 text-surface-300'}"
												>
													Payment: {order.payment_status}
												</span>
												<span
													class="px-2 py-0.5 {order.fulfillment_status === 'fulfilled'
														? 'bg-primary-500 text-surface-950'
														: 'bg-surface-800 text-surface-300'}"
												>
													Fulfillment: {order.fulfillment_status}
												</span>
												{#if Number(order.refunded_cents || 0) > 0 && order.payment_status === 'paid'}
													<span class="bg-tertiary-500 text-surface-950 px-2 py-0.5">
														Refunded: {formatCurrency(order.refunded_cents)}
													</span>
												{/if}
												{#if Number(order.pending_refund_cents || 0) > 0}
													<span class="bg-warning-500 text-surface-950 px-2 py-0.5">
														Pending Refund: {formatCurrency(order.pending_refund_cents)}
													</span>
												{/if}
											</div>
										</div>

										<div class="text-right">
											<div class="text-xl font-black italic tabular-nums">
												{formatCurrency(order.total_cents)}
											</div>
											{#if order.paid_at}
												<p class="text-surface-300 m-0 mt-1 text-xs">
													Paid {formatDate(order.paid_at)}
												</p>
											{/if}
										</div>
									</div>

									<ul
										class="border-surface-800 m-0 flex list-none flex-col gap-1 border-t pt-3 pl-0 text-xs"
									>
										{#each getOrderItems(order.id) as item (item.id)}
											<li class="text-surface-300">
												<span class="text-surface-50 font-bold">{item.quantity} ×</span>
												{item.product_name} — {item.variant_name}
											</li>
										{/each}
									</ul>

									{#if eligibleToFulfill}
										<div class="flex flex-wrap items-center gap-2">
											<form
												method="POST"
												action="?/markFulfilled"
												use:enhance={enhancePreserveState}
											>
												<input type="hidden" name="order_id" value={order.id} />
												<button class="btn btn-sm preset-filled-primary-500" type="submit">
													Mark Fulfilled
												</button>
											</form>
										</div>
									{/if}

									{#if recoveredRefund}
										<div
											class="bg-surface-950 border-surface-800 flex flex-wrap items-center justify-between gap-3 border-2 px-4 py-3 text-xs {recoveredRefund.pending
												? 'border-l-warning-500 border-l-4'
												: recoveredRefund.status === 'failed'
													? 'border-l-error-500 border-l-4'
													: 'border-l-success-500 border-l-4'}"
										>
											<div class="flex min-w-0 flex-col gap-0.5">
												<span class="font-black tracking-[0.14em] uppercase">
													{#if recoveredRefund.pending}
														Refund Pending Confirmation
													{:else if recoveredRefund.status === 'failed'}
														Last Refund Request Failed
													{:else}
														Last Refund Request Succeeded
													{/if}
												</span>
												<span class="text-surface-300 [overflow-wrap:anywhere]">
													{formatCurrency(recoveredRefund.amountCents)}{recoveredRefund.refundId
														? ` · ${recoveredRefund.refundId}`
														: ''}{recoveredRefund.errorMessage
														? ` — ${recoveredRefund.errorMessage}`
														: ''}
												</span>
											</div>
											{#if recoveredRefund.completed && eligibleToRefund}
												<button
													type="button"
													class="btn btn-sm preset-outlined-surface-500"
													onclick={() => startFreshRefundRequest(order.id)}
												>
													New Refund
												</button>
											{/if}
										</div>
									{/if}

									{#if eligibleToRefund}
										<!-- Expandable red-topped danger callout for paid Stripe orders only -->
										<div
											class="bg-surface-950 border-surface-800 border-t-error-500 border-2 border-t-4"
										>
											<button
												id={`order-refund-toggle-${order.id}`}
												data-order-refund-toggle={order.id}
												type="button"
												aria-expanded={isRefundExpanded}
												aria-controls={`order-refund-panel-${order.id}`}
												onclick={() => toggleOrderRefund(order.id)}
												class="hover:bg-surface-900 flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left text-xs font-black tracking-[0.16em] uppercase"
											>
												<span class="flex items-center gap-2">
													<IconShieldAlert
														class="text-error-500 h-4 w-4 shrink-0"
														aria-hidden="true"
													/>
													<span>Danger Zone · Issue Stripe Refund</span>
												</span>
												<IconChevronDown
													class="h-4 w-4 shrink-0 transition-transform {isRefundExpanded
														? 'rotate-180'
														: ''}"
													aria-hidden="true"
												/>
											</button>

											{#if isRefundExpanded}
												{@const refundableCents = remainingRefundableCents(order)}
												{@const isRefundSubmitting = Boolean(refundSubmittingByOrderId[order.id])}
												<form
													id={`order-refund-panel-${order.id}`}
													method="POST"
													action="?/refundOrder"
													use:enhance={createConfirmedEnhance(
														(input) => getRefundOrderConfirmSpec(order, recoveredRefund, input),
														() => enhanceRefundOrder(order.id)
													)}
													class="border-surface-800 flex flex-wrap items-end gap-3 border-t p-4"
												>
													<input type="hidden" name="order_id" value={order.id} />
													<input
														type="hidden"
														name="idempotency_key"
														value={refundIdempotencyKeyByOrderId[order.id] ||
															data?.refundIdempotencyKeys?.[order.id] ||
															''}
													/>

													<label class="flex w-full max-w-full min-w-0 flex-col gap-1.5 sm:w-auto">
														<span
															class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
														>
															Amount (USD)
														</span>
														<input
															name="amount_dollars"
															type="number"
															step="0.01"
															min="0.5"
															max={Math.max(
																refundableCents,
																recoveredRefund ? recoveredRefund.amountCents : 0
															) / 100}
															value={recoveredRefund?.amountDollars ?? ''}
															readonly={Boolean(recoveredRefund?.pending)}
															placeholder={Number(order.refunded_cents || 0) > 0
																? formatCurrency(refundableCents)
																: 'Full amount'}
															oninput={() => handleRefundFieldEdit(order.id)}
															class="input w-full sm:w-36"
														/>
													</label>

													<label class="flex w-full max-w-full min-w-0 flex-col gap-1.5 sm:w-auto">
														<span
															class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
														>
															Reason
														</span>
														{#if recoveredRefund?.pending}
															<input type="hidden" name="reason" value={recoveredRefund.reason} />
														{/if}
														<select
															class="select w-full sm:w-52"
															name={recoveredRefund?.pending ? undefined : 'reason'}
															disabled={Boolean(recoveredRefund?.pending)}
															onchange={() => handleRefundFieldEdit(order.id)}
														>
															<option value="" selected={!recoveredRefund?.reason}>
																Reason (optional)
															</option>
															<option
																value="requested_by_customer"
																selected={recoveredRefund?.reason === 'requested_by_customer'}
															>
																Requested by customer
															</option>
															<option
																value="duplicate"
																selected={recoveredRefund?.reason === 'duplicate'}
															>
																Duplicate
															</option>
															<option
																value="fraudulent"
																selected={recoveredRefund?.reason === 'fraudulent'}
															>
																Fraudulent
															</option>
														</select>
													</label>

													<button
														class="btn btn-sm preset-filled-error-500"
														type="submit"
														disabled={isRefundSubmitting}
													>
														{isRefundSubmitting
															? 'Refunding…'
															: recoveredRefund?.pending
																? 'Retry Refund'
																: 'Refund'}
													</button>
												</form>
											{/if}
										</div>
									{/if}
								</article>
							{/each}
						</div>
					{/if}
				{/if}
			</section>
		{/if}
	</div>

	<!-- NATIVE PRODUCT EDITOR DIALOG (always mounted outside hidden tabs; opened via showModal()) -->
	<dialog
		bind:this={productDialogEl}
		aria-labelledby={selectedProduct ? `product-editor-title-${selectedProduct.id}` : undefined}
		oncancel={handleProductDialogCancel}
		onclick={handleProductDialogClick}
		onclose={handleProductDialogClose}
		class="bg-surface-950 text-surface-50 border-surface-700 border-t-primary-500 backdrop:bg-surface-950/80 m-auto max-h-[92dvh] w-full max-w-[min(72rem,calc(100%-2rem))] flex-col overflow-hidden border-2 border-t-4 p-0 open:flex"
	>
		{#if productModalOpen && selectedProduct}
			<div class="flex min-h-0 flex-1 flex-col">
				<div
					class="border-surface-800 flex shrink-0 items-start justify-between gap-3 border-b-2 px-5 py-4 sm:items-center"
				>
					<div class="min-w-0 flex-1">
						<div class="text-primary-500 text-xs font-bold tracking-[0.22em] uppercase">
							Product Editor
						</div>
						<h2
							id={`product-editor-title-${selectedProduct.id}`}
							class="m-0 mt-1 text-lg break-words sm:text-2xl"
						>
							{selectedProduct.name}
						</h2>
					</div>
					<button
						type="button"
						data-product-modal-close
						class="btn btn-sm preset-outlined-surface-500 shrink-0"
						aria-label="Close product editor"
						onclick={(event) => closeProductModal(null, { triggerEl: event.currentTarget })}
					>
						<IconX class="h-4 w-4 shrink-0" aria-hidden="true" /> Close
					</button>
				</div>

				<div class="flex flex-col gap-6 overflow-y-auto p-5 sm:p-6">
					{#if form?.error}
						<AdminNotice tone="error" title="Action Failed">{form.error}</AdminNotice>
					{:else if form?.success && (form?.updated === 'products' || form?.updated === 'variants')}
						<AdminNotice
							tone={form?.coercedToDraft ? 'warning' : 'success'}
							title={form?.coercedToDraft ? 'Saved as Draft' : 'Saved'}
						>
							{form.message || updateMessages[form.updated] || 'Changes saved.'}
						</AdminNotice>
					{/if}

					<form
						method="POST"
						action="?/saveProduct"
						enctype="multipart/form-data"
						use:enhance={() => enhancePreserveState('modalProduct')}
						oninput={() => markFormDirty('modalProduct')}
						onchange={() => markFormDirty('modalProduct')}
						class="grid gap-4 md:grid-cols-2"
					>
						<input type="hidden" name="store_id" value={data.store.id} />
						<input type="hidden" name="product_id" value={selectedProduct.id} />

						<div class="flex flex-col gap-2">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for={`modal-product-name-${selectedProduct.id}`}
							>
								Name
							</label>
							<input
								id={`modal-product-name-${selectedProduct.id}`}
								name="name"
								class="input w-full"
								value={selectedProduct.name}
								required
							/>
						</div>

						<div class="flex flex-col gap-2">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for={`modal-product-image-${selectedProduct.id}`}
							>
								Replace Image
							</label>
							<input
								id={`modal-product-image-${selectedProduct.id}`}
								name="image_file"
								type="file"
								accept="image/jpeg,image/png,image/webp,image/gif"
								class="input w-full"
							/>
						</div>

						<div class="flex flex-col gap-2">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for={`modal-product-status-${selectedProduct.id}`}
							>
								Status
							</label>
							<select
								id={`modal-product-status-${selectedProduct.id}`}
								name="status"
								class="select w-full"
							>
								<option value="active" selected={selectedProduct.status === 'active'}>
									Active
								</option>
								<option value="draft" selected={selectedProduct.status === 'draft'}>Draft</option>
								<option value="archived" selected={selectedProduct.status === 'archived'}>
									Archived
								</option>
							</select>
						</div>

						<div class="flex flex-col gap-2">
							<label
								class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase"
								for={`modal-product-partner-${selectedProduct.id}`}
							>
								Default Partner
							</label>
							<select
								id={`modal-product-partner-${selectedProduct.id}`}
								name="default_partner"
								class="select w-full"
							>
								<option value="manual" selected={selectedProduct.default_partner !== 'printful'}>
									Manual / Internal
								</option>
								<option value="printful" selected={selectedProduct.default_partner === 'printful'}>
									Printful
								</option>
							</select>
						</div>

						<div class="flex flex-col gap-2 md:col-span-2">
							<div class="flex flex-wrap items-center gap-2 text-xs font-bold uppercase">
								<span class="bg-surface-800 text-surface-50 px-2 py-0.5">
									Source: {selectedProduct.source_of_truth === 'printful' ? 'Printful' : 'Local'}
								</span>
								<span
									class="bg-surface-800 text-surface-300 inline-flex items-center gap-1 px-2 py-0.5"
								>
									<IconTag class="h-3 w-3" />
									{getProductItemType(selectedProduct)}
								</span>
								{#if selectedProduct.external_product_id}
									<span class="bg-primary-500 text-surface-950 px-2 py-0.5 font-black">
										Printful Product {selectedProduct.external_product_id}
									</span>
								{/if}
							</div>

							<label
								class="text-surface-300 mt-1 text-xs font-bold tracking-[0.18em] uppercase"
								for={`modal-product-desc-${selectedProduct.id}`}
							>
								Description
							</label>
							<textarea
								id={`modal-product-desc-${selectedProduct.id}`}
								name="description"
								class="textarea w-full"
								rows="3">{selectedProduct.description || ''}</textarea
							>
						</div>

						<div class="flex flex-col gap-3 md:col-span-2">
							{#if productPreviewImage(selectedProduct)}
								<div
									class="bg-surface-900 border-surface-800 flex flex-wrap items-center gap-3 border p-3 text-xs"
								>
									<img
										src={productPreviewImage(selectedProduct)}
										alt={selectedProduct.name}
										class="h-12 w-12 object-cover"
									/>
									<a
										href={productPreviewImage(selectedProduct)}
										target="_blank"
										rel="noopener noreferrer"
										class="text-primary-500 inline-flex items-center font-bold uppercase pointer-coarse:min-h-11"
									>
										Current image
									</a>
									<label
										class="ml-auto flex cursor-pointer items-center gap-2 font-bold pointer-coarse:min-h-11"
									>
										<input type="checkbox" class="checkbox" name="clear_image" value="1" />
										<span>Clear image</span>
									</label>
								</div>
							{/if}

							<div>
								<button class="btn preset-filled-primary-500" type="submit">Save Product</button>
							</div>
						</div>
					</form>

					<!-- VARIANTS MANAGEMENT -->
					<div
						class="bg-surface-900 border-surface-800 border-t-secondary-500 flex flex-col gap-4 border-2 border-t-4 p-4"
					>
						<h3 class="m-0 text-base">Variants ({selectedProduct.variants?.length ?? 0})</h3>

						{#if (selectedProduct.variants?.length ?? 0) === 0}
							<p class="text-surface-300 m-0 text-xs">No variants yet.</p>
						{:else}
							<div class="flex flex-col gap-3">
								{#each selectedProduct.variants as variant (variant.id)}
									<div class="bg-surface-950 border-surface-800 flex flex-col gap-3 border p-3">
										<form
											method="POST"
											action="?/saveVariant"
											use:enhance={() => enhancePreserveState(`modalVariant:${variant.id}`)}
											oninput={() => markFormDirty(`modalVariant:${variant.id}`)}
											onchange={() => markFormDirty(`modalVariant:${variant.id}`)}
											class="grid gap-3 md:grid-cols-4"
										>
											<input type="hidden" name="product_id" value={selectedProduct.id} />
											<input type="hidden" name="variant_id" value={variant.id} />

											<div class="flex flex-col gap-1.5 md:col-span-2">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-name-${variant.id}`}
												>
													Name
												</label>
												<input
													id={`modal-variant-name-${variant.id}`}
													class="input w-full"
													name="name"
													value={variant.name}
													required
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-price-${variant.id}`}
												>
													Price (USD)
												</label>
												<input
													id={`modal-variant-price-${variant.id}`}
													class="input w-full"
													name="price_dollars"
													type="number"
													min="0.5"
													step="0.01"
													value={Number(variant.price_cents || 0) / 100}
													required
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-sku-${variant.id}`}
												>
													SKU
												</label>
												<input
													id={`modal-variant-sku-${variant.id}`}
													class="input w-full"
													name="sku"
													value={variant.sku || ''}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-size-${variant.id}`}
												>
													Size
												</label>
												<input
													id={`modal-variant-size-${variant.id}`}
													class="input w-full"
													name="size"
													value={variant.option_values?.size || ''}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-color-${variant.id}`}
												>
													Color
												</label>
												<input
													id={`modal-variant-color-${variant.id}`}
													class="input w-full"
													name="color"
													value={variant.option_values?.color || ''}
												/>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-provider-${variant.id}`}
												>
													Provider
												</label>
												<select
													id={`modal-variant-provider-${variant.id}`}
													name="partner_provider"
													class="select w-full"
												>
													<option value="manual" selected={variant.partner_provider !== 'printful'}>
														Manual
													</option>
													<option
														value="printful"
														selected={variant.partner_provider === 'printful'}
													>
														Printful
													</option>
												</select>
											</div>

											<div class="flex flex-col gap-1.5">
												<label
													class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
													for={`modal-variant-ref-${variant.id}`}
												>
													Printful Item Ref
												</label>
												<input
													id={`modal-variant-ref-${variant.id}`}
													class="input w-full"
													name="partner_variant_ref"
													value={variant.partner_variant_ref || ''}
												/>
											</div>

											<div class="flex flex-wrap items-center gap-2 md:col-span-4">
												<select class="select w-auto" name="is_active" aria-label="Variant status">
													<option value="1" selected={variant.is_active === true}>Active</option>
													<option value="0" selected={variant.is_active !== true}>Inactive</option>
												</select>
												<button class="btn btn-sm preset-outlined-surface-500" type="submit">
													Save Variant
												</button>
											</div>
										</form>

										<div>
											<form
												method="POST"
												action="?/deleteVariant"
												use:enhance={createConfirmedEnhance(
													() => getDeleteVariantConfirmSpec(selectedProduct, variant),
													() => enhancePreserveState(`modalVariant:${variant.id}`)
												)}
											>
												<input type="hidden" name="variant_id" value={variant.id} />
												<button
													data-modal-delete-variant-btn
													class="btn btn-sm preset-filled-error-500"
													type="submit"
												>
													Delete Variant
												</button>
											</form>
										</div>
									</div>
								{/each}
							</div>
						{/if}

						<form
							method="POST"
							action="?/saveVariant"
							use:enhance={() => enhanceResetOnSuccess('modalNewVariant')}
							oninput={() => markFormDirty('modalNewVariant')}
							onchange={() => markFormDirty('modalNewVariant')}
							class="border-surface-800 grid gap-3 border-t-2 pt-4 md:grid-cols-4"
						>
							<input type="hidden" name="product_id" value={selectedProduct.id} />

							<div class="flex flex-col gap-1.5 md:col-span-2">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-name-${selectedProduct.id}`}
								>
									New Variant Name
								</label>
								<input
									id={`modal-new-variant-name-${selectedProduct.id}`}
									class="input w-full"
									name="name"
									required
								/>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-price-${selectedProduct.id}`}
								>
									Price (USD)
								</label>
								<input
									id={`modal-new-variant-price-${selectedProduct.id}`}
									class="input w-full"
									name="price_dollars"
									type="number"
									min="0.5"
									step="0.01"
									required
								/>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-sku-${selectedProduct.id}`}
								>
									SKU
								</label>
								<input
									id={`modal-new-variant-sku-${selectedProduct.id}`}
									class="input w-full"
									name="sku"
								/>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-size-${selectedProduct.id}`}
								>
									Size
								</label>
								<input
									id={`modal-new-variant-size-${selectedProduct.id}`}
									class="input w-full"
									name="size"
								/>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-color-${selectedProduct.id}`}
								>
									Color
								</label>
								<input
									id={`modal-new-variant-color-${selectedProduct.id}`}
									class="input w-full"
									name="color"
								/>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-provider-${selectedProduct.id}`}
								>
									Provider
								</label>
								<select
									id={`modal-new-variant-provider-${selectedProduct.id}`}
									name="partner_provider"
									class="select w-full"
								>
									<option value="manual">Manual</option>
									<option value="printful">Printful</option>
								</select>
							</div>

							<div class="flex flex-col gap-1.5">
								<label
									class="text-surface-300 text-[0.7rem] font-bold tracking-[0.16em] uppercase"
									for={`modal-new-variant-ref-${selectedProduct.id}`}
								>
									Printful Item Ref
								</label>
								<input
									id={`modal-new-variant-ref-${selectedProduct.id}`}
									class="input w-full"
									name="partner_variant_ref"
								/>
								<p class="text-surface-300 m-0 text-[0.7rem]">
									For Printful v2, enter productId:variantId or JSON with optional placements.
								</p>
							</div>

							<div class="md:col-span-4">
								<button class="btn btn-sm preset-filled-primary-500" type="submit">
									Add Variant
								</button>
							</div>
						</form>
					</div>

					<!-- PRODUCT DANGER ZONE -->
					<div
						class="bg-surface-900 border-surface-800 border-t-error-500 flex flex-wrap items-center justify-between gap-3 border-2 border-t-4 p-4"
					>
						<div>
							<h3 class="m-0 text-sm">Danger Zone</h3>
							<p class="text-surface-300 m-0 mt-1 text-xs">
								Permanently remove this product and its variants from the catalog.
							</p>
						</div>
						<form
							method="POST"
							action="?/deleteProduct"
							use:enhance={createConfirmedEnhance(
								() => getDeleteProductConfirmSpec(selectedProduct),
								() => enhanceDeleteProduct(selectedProduct.id)
							)}
						>
							<input type="hidden" name="product_id" value={selectedProduct.id} />
							<button class="btn btn-sm preset-filled-error-500" type="submit">
								Delete Product
							</button>
						</form>
					</div>
				</div>
			</div>
		{/if}
	</dialog>
</div>

<ConfirmDialog
	bind:open={confirmDialogOpen}
	title={confirmDialogConfig.title}
	description={confirmDialogConfig.description}
	details={confirmDialogConfig.details}
	warning={confirmDialogConfig.warning}
	confirmLabel={confirmDialogConfig.confirmLabel}
	busyLabel={confirmDialogConfig.busyLabel}
	cancelLabel={confirmDialogConfig.cancelLabel}
	tone={confirmDialogConfig.tone}
	busy={destructiveSubmitting}
	returnFocusEl={confirmDialogConfig.returnFocusEl}
	onConfirm={confirmDialogConfig.onConfirm}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	onConfirm={() => unsavedNavigationGuard.confirmLeave()}
	onCancel={() => unsavedNavigationGuard.cancelLeave()}
/>

<style>
	@layer base {
		:global(:where(.manage-page :is(.grid, .inline-grid, [class*=':grid']))) {
			grid-auto-columns: minmax(0, 1fr);
			min-width: 0;
		}

		:global(:where(.manage-page :is(.grid, .inline-grid, [class*=':grid']) > *)),
		:global(:where(.manage-page :is(.grid, .inline-grid, [class*=':grid']) > .contents > *)) {
			min-width: 0;
		}

		:global(
			:where(.manage-page :is(input:not([type='checkbox']):not([type='radio']), select, textarea))
		) {
			min-width: 0;
			max-width: 100%;
		}
	}

	/* Lane Lines fixed asphalt ground rules matching src/routes/admin/+layout.svelte */
	.manage-page {
		color-scheme: dark;
		--color-error-contrast-500: var(--color-surface-950);
	}

	.manage-page :global(:is(h1, h2, h3, h4, h5, h6)) {
		color: var(--color-surface-50);
	}

	.manage-page :global(:is(.input, .select, .textarea)) {
		background-color: var(--color-surface-950);
		border-width: 2px;
		border-color: var(--color-surface-500);
		color: var(--color-surface-50);
	}

	.manage-page :global(:is(.input, .select, .textarea):focus) {
		border-color: var(--color-primary-500);
	}

	.manage-page :global(:is(.input, .textarea)::placeholder) {
		color: var(--color-surface-400);
	}

	.manage-page :global(.checkbox) {
		background-color: var(--color-surface-950);
		border: 2px solid var(--color-surface-400);
	}

	.manage-page :global(.checkbox:checked) {
		background-color: var(--color-secondary-500);
		border-color: var(--color-secondary-500);
	}

	.manage-page :global(.btn[class*='preset-outlined']) {
		border-width: 2px;
		color: var(--color-surface-50);
	}

	.manage-page :global(.btn[class*='preset-outlined-surface']:hover) {
		border-color: var(--color-primary-500);
		color: var(--color-primary-500);
	}

	.manage-page :global(.btn[class*='preset-outlined-error']) {
		border-color: var(--color-error-400);
		color: var(--color-error-200);
	}
</style>
