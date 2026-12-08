<script>
	import IconTrash from '@lucide/svelte/icons/trash';
	import { slide } from 'svelte/transition';

	/**
	 * @type {{
	 *   selectedShifts?: any[],
	 *   opportunity?: Record<string, any>,
	 *   requiresSelection?: boolean,
	 *   onRemoveShift?: (id: any) => any,
	 *   requireSelectionMessage?: string,
	 *   optionalSelectionMessage?: string
	 * }}
	 */
	let {
		selectedShifts = [],
		opportunity = {},
		requiresSelection = false,
		onRemoveShift = () => {},
		requireSelectionMessage = 'Select at least one shift above to enable signup.',
		optionalSelectionMessage = 'Organizers will confirm exact timing when they reach out.'
	} = $props();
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
					class="bg-tertiary-500 text-surface-950 hover:bg-primary-500 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 px-3.5 py-2.5 text-xs font-black tracking-wide uppercase transition"
					onclick={() => onRemoveShift(item.id)}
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
