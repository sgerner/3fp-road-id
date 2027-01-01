<script>
	import IconTrash from '@lucide/svelte/icons/trash';
	import { tick } from 'svelte';
	import { slide } from 'svelte/transition';

	/**
	 * @type {{
	 *   selectedShifts?: any[],
	 *   opportunity?: Record<string, any>,
	 *   requiresSelection?: boolean,
	 *   onRemoveShift?: (id: any) => any,
	 *   onEmptyAfterRemove?: (() => any) | undefined,
	 *   requireSelectionMessage?: string,
	 *   optionalSelectionMessage?: string
	 * }}
	 */
	let {
		selectedShifts = [],
		opportunity = {},
		requiresSelection = false,
		onRemoveShift = () => {},
		onEmptyAfterRemove = undefined,
		requireSelectionMessage = 'Select at least one shift above to enable signup.',
		optionalSelectionMessage = 'Organizers will confirm exact timing when they reach out.'
	} = $props();

	/** @type {Map<string, HTMLButtonElement>} */
	const removeButtonEls = new Map();

	/**
	 * @param {HTMLButtonElement} node
	 * @param {any} shiftId
	 */
	function registerRemoveButton(node, shiftId) {
		let currentKey = String(shiftId);
		removeButtonEls.set(currentKey, node);
		return {
			/** @param {any} nextShiftId */
			update(nextShiftId) {
				const nextKey = String(nextShiftId);
				if (nextKey !== currentKey) {
					if (removeButtonEls.get(currentKey) === node) {
						removeButtonEls.delete(currentKey);
					}
					currentKey = nextKey;
					removeButtonEls.set(currentKey, node);
				}
			},
			destroy() {
				if (removeButtonEls.get(currentKey) === node) {
					removeButtonEls.delete(currentKey);
				}
			}
		};
	}

	/**
	 * @param {any} shiftId
	 */
	async function handleRemoveShift(shiftId) {
		const previousIds = selectedShifts.map((entry) => String(entry.id));
		const removedKey = String(shiftId);
		const removedIndex = previousIds.indexOf(removedKey);
		const expectedRemainingIds = previousIds.filter((id) => id !== removedKey);

		await onRemoveShift(shiftId);
		await tick();

		if (expectedRemainingIds.length === 0) {
			await onEmptyAfterRemove?.();
			return;
		}

		const remainingIds = selectedShifts.map((entry) => String(entry.id));
		if (remainingIds.includes(removedKey)) {
			return;
		}

		if (remainingIds.length > 0) {
			const nextIndex = removedIndex >= 0 ? Math.min(removedIndex, remainingIds.length - 1) : 0;
			const targetBtn = removeButtonEls.get(remainingIds[nextIndex]);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}

		await onEmptyAfterRemove?.();
	}
</script>

{#if selectedShifts.length}
	<ul
		class="border-surface-950 divide-surface-800 bg-surface-950 text-surface-50 m-0 list-none divide-y border-[3px] p-0 text-sm"
	>
		{#each selectedShifts as item (item.id)}
			<li transition:slide class="flex items-center justify-between gap-3 px-4 py-3">
				<div class="flex min-w-0 flex-col gap-0.5">
					<p class="text-primary-500 m-0 text-xs font-black tracking-[0.16em] uppercase">
						{opportunity.title || 'Untitled role'}
					</p>
					<span class="text-surface-50 font-bold wrap-anywhere">{item.label}</span>
				</div>
				<button
					type="button"
					data-selected-shift-remove={String(item.id)}
					use:registerRemoveButton={item.id}
					class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 px-3.5 py-2.5 text-xs font-black tracking-wide uppercase transition"
					onclick={() => handleRemoveShift(item.id)}
				>
					<IconTrash class="h-3.5 w-3.5 shrink-0" />
					<span>Remove</span>
				</button>
			</li>
		{/each}
	</ul>
{:else if requiresSelection}
	<p class="bg-tertiary-500 text-surface-950 m-0 px-4 py-3 text-xs font-black uppercase">
		{requireSelectionMessage}
	</p>
{:else}
	<p class="m-0 text-xs opacity-80">{optionalSelectionMessage}</p>
{/if}
