<script>
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';

	/**
	 * @type {{
	 *   open?: boolean;
	 *   title?: string;
	 *   description?: string;
	 *   warning?: string;
	 *   confirmLabel?: string;
	 *   busyLabel?: string;
	 *   cancelLabel?: string;
	 *   returnFocusEl?: HTMLElement | null;
	 *   onConfirm?: () => unknown | Promise<unknown>;
	 *   onCancel?: () => void;
	 * }}
	 */
	let {
		open = false,
		title = 'Leave without saving?',
		description = 'You have unsaved changes. If you leave now, your edits will be lost.',
		warning = '',
		confirmLabel = 'Leave page',
		busyLabel = 'Leaving…',
		cancelLabel = 'Stay on page',
		returnFocusEl = null,
		onConfirm = () => {},
		onCancel = () => {}
	} = $props();

	async function handleConfirm() {
		try {
			await onConfirm?.();
		} catch {
			// Guard resets bypass state and closes the dialog in finally.
		}
	}
</script>

<ConfirmDialog
	{open}
	{title}
	{description}
	{warning}
	{confirmLabel}
	{busyLabel}
	{cancelLabel}
	tone="warning"
	{returnFocusEl}
	onConfirm={handleConfirm}
	{onCancel}
/>
