<script>
	import { onDestroy, tick } from 'svelte';
	import IconAlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSend from '@lucide/svelte/icons/send';
	import IconX from '@lucide/svelte/icons/x';
	import { acquireDocumentScrollLock, isDialogBackdropClick } from './modalDialog.js';

	/**
	 * @typedef {{ label: string; value: string }} ConfirmDialogDetail
	 */

	/**
	 * @type {{
	 *   open?: boolean;
	 *   title?: string;
	 *   description?: string;
	 *   details?: ConfirmDialogDetail[];
	 *   warning?: string;
	 *   confirmLabel?: string;
	 *   busyLabel?: string;
	 *   cancelLabel?: string;
	 *   tone?: 'danger' | 'warning' | 'primary';
	 *   busy?: boolean;
	 *   returnFocusEl?: HTMLElement | null;
	 *   onConfirm?: () => void | Promise<void>;
	 *   onCancel?: () => void;
	 * }}
	 */
	let {
		open = $bindable(false),
		title = 'Confirm action',
		description = '',
		details = [],
		warning = '',
		confirmLabel = 'Confirm',
		busyLabel = '',
		cancelLabel = 'Cancel',
		tone = 'danger',
		busy = false,
		returnFocusEl = null,
		onConfirm = () => {},
		onCancel = () => {}
	} = $props();

	const uid = $props.id();
	const titleId = `${uid}-confirm-title`;
	const descId = `${uid}-confirm-desc`;

	/** @type {HTMLDialogElement | null} */
	let dialogEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let cancelBtnEl = $state(null);
	let confirming = $state(false);

	const isBusy = $derived(busy || confirming);
	const resolvedBusyLabel = $derived(busyLabel || `${confirmLabel}…`);
	const validDetails = $derived(
		Array.isArray(details)
			? details.filter(
					(item) => item && typeof item.label === 'string' && typeof item.value === 'string'
				)
			: []
	);
	const confirmButtonClass = $derived.by(() => {
		if (tone === 'warning') return 'btn preset-filled-warning-500 min-h-11 gap-2 px-4';
		if (tone === 'primary') return 'btn preset-filled-primary-500 min-h-11 gap-2 px-4';
		return 'btn preset-filled-error-500 min-h-11 gap-2 px-4';
	});
	const iconBadgeClass = $derived.by(() => {
		if (tone === 'warning') return 'confirm-dialog__icon confirm-dialog__icon--warning';
		if (tone === 'primary') return 'confirm-dialog__icon confirm-dialog__icon--primary';
		return 'confirm-dialog__icon confirm-dialog__icon--danger';
	});

	let suppressedCloseEvents = 0;
	/** @type {(() => void) | null} */
	let releaseScrollLock = null;
	/** @type {HTMLElement | null} */
	let previouslyFocusedEl = null;

	function lockDocumentScroll() {
		if (!releaseScrollLock) {
			releaseScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockDocumentScroll() {
		releaseScrollLock?.();
		releaseScrollLock = null;
	}

	onDestroy(() => {
		unlockDocumentScroll();
	});

	/**
	 * @param {HTMLElement | null} targetEl
	 */
	async function restoreFocus(targetEl) {
		await tick();
		if (targetEl && targetEl.isConnected && typeof targetEl.focus === 'function') {
			targetEl.focus({ preventScroll: true });
		}
	}

	$effect(() => {
		if (!dialogEl) return;
		if (open && !dialogEl.open) {
			previouslyFocusedEl =
				returnFocusEl ||
				(typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null);
			lockDocumentScroll();
			try {
				dialogEl.showModal();
			} catch (error) {
				unlockDocumentScroll();
				throw error;
			}
			if (!dialogEl.open) {
				unlockDocumentScroll();
				return;
			}
			void tick().then(() => {
				cancelBtnEl?.focus?.({ preventScroll: true });
			});
		} else if (!open && dialogEl.open) {
			suppressedCloseEvents += 1;
			dialogEl.close();
			unlockDocumentScroll();
		}
	});

	/**
	 * @param {{ invokeCancel?: boolean; restoreTriggerFocus?: boolean }} [options]
	 */
	function closeDialog(options = {}) {
		const { invokeCancel = false, restoreTriggerFocus = false } = options;
		const focusTarget = returnFocusEl || previouslyFocusedEl;
		if (dialogEl?.open) {
			suppressedCloseEvents += 1;
			dialogEl.close();
		}
		unlockDocumentScroll();
		if (open) {
			open = false;
		}
		if (invokeCancel) {
			onCancel?.();
		}
		if (restoreTriggerFocus) {
			void restoreFocus(focusTarget);
		}
	}

	function dismissAsCancel() {
		if (isBusy) return;
		closeDialog({ invokeCancel: true, restoreTriggerFocus: true });
	}

	/**
	 * @param {Event} event
	 */
	function handleDialogCancel(event) {
		event.preventDefault();
		event.stopPropagation();
		dismissAsCancel();
	}

	function handleDialogClose() {
		if (suppressedCloseEvents > 0) {
			suppressedCloseEvents -= 1;
			unlockDocumentScroll();
			return;
		}
		if (dialogEl?.open) return;
		unlockDocumentScroll();
		if (open) {
			open = false;
		}
		onCancel?.();
		void restoreFocus(returnFocusEl || previouslyFocusedEl);
	}

	/**
	 * @param {KeyboardEvent} event
	 */
	function handleDialogKeydown(event) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			dismissAsCancel();
		}
	}

	/**
	 * @param {MouseEvent} event
	 */
	function handleDialogClick(event) {
		if (isDialogBackdropClick(event)) {
			event.stopPropagation();
			dismissAsCancel();
		}
	}

	async function handleConfirmClick() {
		if (isBusy) return;
		confirming = true;
		try {
			await onConfirm?.();
			closeDialog({ invokeCancel: false, restoreTriggerFocus: true });
		} finally {
			confirming = false;
		}
	}
</script>

<dialog
	bind:this={dialogEl}
	class="confirm-dialog bg-surface-50-950 text-surface-950-50"
	aria-labelledby={titleId}
	aria-describedby={description ? descId : undefined}
	oncancel={handleDialogCancel}
	onclose={handleDialogClose}
	onkeydown={handleDialogKeydown}
	onclick={handleDialogClick}
>
	<div class="confirm-dialog__panel">
		<div class="confirm-dialog__header">
			<div class="flex min-w-0 items-start gap-3">
				<div class={iconBadgeClass} aria-hidden="true">
					{#if tone === 'primary'}
						<IconSend class="h-5 w-5" />
					{:else}
						<IconAlertTriangle class="h-5 w-5" />
					{/if}
				</div>
				<div class="min-w-0">
					<h2 id={titleId} class="text-lg font-bold tracking-tight">{title}</h2>
					{#if description}
						<p id={descId} class="text-surface-700-300 mt-1.5 text-sm leading-relaxed">
							{description}
						</p>
					{/if}
				</div>
			</div>
			<button
				type="button"
				class="btn-icon preset-tonal-surface min-h-11 min-w-11 shrink-0"
				aria-label="Close confirmation dialog"
				onclick={dismissAsCancel}
				disabled={isBusy}
			>
				<IconX class="h-4 w-4" aria-hidden="true" />
			</button>
		</div>

		{#if validDetails.length > 0}
			<dl class="confirm-dialog__details">
				{#each validDetails as detail}
					<div class="confirm-dialog__detail-row">
						<dt class="confirm-dialog__detail-label">{detail.label}</dt>
						<dd class="confirm-dialog__detail-value">{detail.value}</dd>
					</div>
				{/each}
			</dl>
		{/if}

		{#if warning}
			<div
				class="confirm-dialog__warning"
				class:confirm-dialog__warning--danger={tone === 'danger'}
				role="note"
			>
				<IconAlertTriangle class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				<p class="m-0 text-sm leading-snug">{warning}</p>
			</div>
		{/if}

		<div class="confirm-dialog__actions">
			<button
				bind:this={cancelBtnEl}
				type="button"
				class="btn preset-tonal-surface min-h-11 px-4"
				onclick={dismissAsCancel}
				disabled={isBusy}
			>
				{cancelLabel}
			</button>
			<button
				type="button"
				class={confirmButtonClass}
				onclick={handleConfirmClick}
				disabled={isBusy}
				aria-busy={isBusy}
			>
				{#if isBusy}
					<IconLoader class="h-4 w-4 animate-spin" aria-hidden="true" />
					<span>{resolvedBusyLabel}</span>
				{:else}
					<span>{confirmLabel}</span>
				{/if}
			</button>
		</div>
	</div>
</dialog>

<style>
	.confirm-dialog {
		width: min(480px, calc(100vw - 2rem));
		max-height: calc(100dvh - 2rem);
		margin: auto;
		padding: 0;
		border: 1px solid color-mix(in srgb, var(--color-surface-500) 35%, transparent);
		box-shadow: 0 24px 80px rgba(0, 0, 0, 0.45);
		overflow-y: auto;
		overscroll-behavior: contain;
	}

	.confirm-dialog::backdrop {
		background: rgba(16, 24, 39, 0.72);
		backdrop-filter: blur(4px);
	}

	.confirm-dialog__panel {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		padding: 1.5rem;
	}

	.confirm-dialog__header {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.75rem;
	}

	.confirm-dialog__icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.5rem;
		height: 2.5rem;
		flex-shrink: 0;
		border: 1px solid transparent;
	}

	.confirm-dialog__icon--danger {
		background: color-mix(in srgb, var(--color-error-500) 14%, transparent);
		border-color: color-mix(in srgb, var(--color-error-500) 32%, transparent);
		color: var(--color-error-500);
	}

	.confirm-dialog__icon--warning {
		background: color-mix(in srgb, var(--color-warning-500) 14%, transparent);
		border-color: color-mix(in srgb, var(--color-warning-500) 32%, transparent);
		color: var(--color-warning-500);
	}

	.confirm-dialog__icon--primary {
		background: color-mix(in srgb, var(--color-primary-500) 14%, transparent);
		border-color: color-mix(in srgb, var(--color-primary-500) 32%, transparent);
		color: var(--color-primary-500);
	}

	.confirm-dialog__details {
		margin: 0;
		padding: 0.875rem 1rem;
		border: 1px solid color-mix(in srgb, var(--color-surface-500) 24%, transparent);
		background: color-mix(in srgb, var(--color-surface-500) 8%, transparent);
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.confirm-dialog__detail-row {
		display: grid;
		grid-template-columns: minmax(6.5rem, auto) minmax(0, 1fr);
		gap: 0.25rem 0.75rem;
		align-items: baseline;
	}

	.confirm-dialog__detail-label {
		font-size: 0.75rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		opacity: 0.7;
	}

	.confirm-dialog__detail-value {
		margin: 0;
		font-size: 0.875rem;
		line-height: 1.4;
		overflow-wrap: anywhere;
	}

	.confirm-dialog__warning {
		display: flex;
		align-items: flex-start;
		gap: 0.625rem;
		padding: 0.75rem 0.875rem;
		border: 1px solid color-mix(in srgb, var(--color-warning-500) 40%, transparent);
		background: color-mix(in srgb, var(--color-warning-500) 12%, transparent);
		color: inherit;
	}

	.confirm-dialog__warning--danger {
		border-color: color-mix(in srgb, var(--color-error-500) 42%, transparent);
		background: color-mix(in srgb, var(--color-error-500) 12%, transparent);
	}

	.confirm-dialog__actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: flex-end;
		gap: 0.625rem;
		padding-top: 0.25rem;
	}

	@media (max-width: 440px) {
		.confirm-dialog__panel {
			padding: 1.125rem;
		}

		.confirm-dialog__detail-row {
			grid-template-columns: 1fr;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.confirm-dialog :global(.animate-spin) {
			animation: none;
		}
	}
</style>
