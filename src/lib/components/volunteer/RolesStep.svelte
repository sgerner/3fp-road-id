<script>
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash from '@lucide/svelte/icons/trash';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import { tick } from 'svelte';

	/**
	 * @type {{
	 *   opportunities?: any[],
	 *   opportunityTypeOptions?: any[],
	 *   onAddOpportunity?: () => any,
	 *   onRemoveOpportunity?: (id: any) => any,
	 *   onUpdateOpportunity?: (id: any, patch: Record<string, any>) => any,
	 *   onAddShift?: (opportunityId: any) => any,
	 *   onRemoveShift?: (opportunityId: any, shiftId: any) => any,
	 *   onUpdateShift?: (opportunityId: any, shiftId: any, patch: Record<string, any>) => any
	 * }}
	 */
	let {
		opportunities = [],
		opportunityTypeOptions = [],
		onAddOpportunity = () => {},
		onRemoveOpportunity = () => {},
		onUpdateOpportunity = () => {},
		onAddShift = () => {},
		onRemoveShift = () => {},
		onUpdateShift = () => {}
	} = $props();

	// Keep track of which roles have their advanced settings expanded
	/** @type {Record<string, boolean>} */
	let expandedSettings = $state({});
	/**
	 * @param {any} id
	 */
	function toggleAdvanced(id) {
		expandedSettings[id] = !expandedSettings[id];
	}

	/** @type {Map<string, HTMLButtonElement>} */
	const roleRemoveButtonEls = new Map();
	/** @type {Map<string, HTMLButtonElement>} */
	const shiftRemoveButtonEls = new Map();
	/** @type {Map<string, HTMLButtonElement>} */
	const addShiftButtonEls = new Map();
	/** @type {HTMLButtonElement | null} */
	let addRoleButtonEl = $state(null);

	/**
	 * @param {Map<string, HTMLButtonElement>} map
	 */
	function createButtonRegistrar(map) {
		/**
		 * @param {HTMLButtonElement} node
		 * @param {any} key
		 */
		return function registerButton(node, key) {
			let currentKey = String(key);
			map.set(currentKey, node);
			return {
				/** @param {any} nextKey */
				update(nextKey) {
					const resolvedKey = String(nextKey);
					if (resolvedKey !== currentKey) {
						if (map.get(currentKey) === node) {
							map.delete(currentKey);
						}
						currentKey = resolvedKey;
						map.set(currentKey, node);
					}
				},
				destroy() {
					if (map.get(currentKey) === node) {
						map.delete(currentKey);
					}
				}
			};
		};
	}

	const registerRoleRemoveButton = createButtonRegistrar(roleRemoveButtonEls);
	const registerShiftRemoveButton = createButtonRegistrar(shiftRemoveButtonEls);
	const registerAddShiftButton = createButtonRegistrar(addShiftButtonEls);

	/**
	 * @param {any} opportunityId
	 */
	async function handleRemoveOpportunity(opportunityId) {
		const previousIds = (opportunities ?? []).map((entry) => String(entry.id));
		const removedKey = String(opportunityId);
		const removedIndex = previousIds.indexOf(removedKey);

		await onRemoveOpportunity(opportunityId);
		await tick();

		const remainingIds = (opportunities ?? []).map((entry) => String(entry.id));
		if (remainingIds.includes(removedKey)) {
			return;
		}

		if (remainingIds.length > 0) {
			const nextIndex = removedIndex >= 0 ? Math.min(removedIndex, remainingIds.length - 1) : 0;
			const targetBtn = roleRemoveButtonEls.get(remainingIds[nextIndex]);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}

		if (addRoleButtonEl?.isConnected) {
			addRoleButtonEl.focus({ preventScroll: true });
		}
	}

	/**
	 * @param {any} opportunityId
	 * @param {any} shiftId
	 */
	async function handleRemoveShift(opportunityId, shiftId) {
		const opportunityKey = String(opportunityId);
		const removedKey = String(shiftId);
		const previousOpportunity = (opportunities ?? []).find(
			(entry) => String(entry.id) === opportunityKey
		);
		const previousShiftIds = (previousOpportunity?.shifts ?? []).map((entry) => String(entry.id));
		const removedIndex = previousShiftIds.indexOf(removedKey);

		await onRemoveShift(opportunityId, shiftId);
		await tick();

		const currentOpportunity = (opportunities ?? []).find(
			(entry) => String(entry.id) === opportunityKey
		);
		if (!currentOpportunity) {
			return;
		}

		const remainingShiftIds = (currentOpportunity.shifts ?? []).map((entry) => String(entry.id));
		if (remainingShiftIds.includes(removedKey)) {
			return;
		}

		if (remainingShiftIds.length > 0) {
			const nextIndex =
				removedIndex >= 0 ? Math.min(removedIndex, remainingShiftIds.length - 1) : 0;
			const targetBtn = shiftRemoveButtonEls.get(
				`${opportunityKey}:${remainingShiftIds[nextIndex]}`
			);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}

		const addShiftBtn = addShiftButtonEls.get(opportunityKey);
		if (addShiftBtn?.isConnected) {
			addShiftBtn.focus({ preventScroll: true });
		}
	}
</script>

<div class="min-w-0 space-y-8">
	{#each opportunities as opportunity, idx (opportunity.id)}
		<div class={idx > 0 ? 'border-surface-500/15 min-w-0 border-t pt-8' : 'min-w-0'}>
			<div
				class="mb-6 flex min-w-0 flex-col items-start justify-between gap-3 md:flex-row md:items-center md:gap-4"
			>
				<div class="w-full min-w-0 flex-grow">
					<input
						id={`title-${opportunity.id}`}
						class="input text-surface-950-50 border-primary-500 bg-primary-500/10 min-h-11 w-full max-w-full min-w-0 border-b text-xl font-bold sm:text-3xl"
						aria-label={`Role ${idx + 1} title`}
						value={opportunity.title}
						oninput={(e) => onUpdateOpportunity(opportunity.id, { title: e.currentTarget.value })}
						placeholder={`Role ${idx + 1} (e.g. Course Marshal)`}
					/>
				</div>
				<div
					class="mt-2 flex w-full min-w-0 shrink-0 items-center justify-between gap-3 md:mt-0 md:w-auto"
				>
					<select
						id={`type-${opportunity.id}`}
						class="select preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2 text-base sm:text-sm md:w-auto md:min-w-[240px]"
						value={opportunity.opportunityType}
						aria-label={`Role ${idx + 1} type`}
						onchange={(e) =>
							onUpdateOpportunity(opportunity.id, { opportunityType: e.currentTarget.value })}
					>
						{#each opportunityTypeOptions as option}
							<option value={option.value}>{option.label}</option>
						{/each}
					</select>
					<button
						type="button"
						use:registerRoleRemoveButton={opportunity.id}
						class="btn-icon preset-tonal-error flex size-11 shrink-0 items-center justify-center"
						aria-label={opportunity.title?.trim()
							? `Remove role ${opportunity.title.trim()}`
							: `Remove role ${idx + 1}`}
						onclick={() => handleRemoveOpportunity(opportunity.id)}
					>
						<IconTrash class="h-4 w-4" />
					</button>
				</div>
			</div>

			<div class="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
				<div class="flex min-w-0 flex-col gap-1.5 md:col-span-2">
					<label class="text-surface-800-200 text-sm font-medium" for={`desc-${opportunity.id}`}
						>Description <span class="text-surface-600-400 font-normal">(optional)</span></label
					>
					<textarea
						id={`desc-${opportunity.id}`}
						class="textarea preset-tonal-surface min-h-24 w-full max-w-full min-w-0 px-4 py-2"
						value={opportunity.description}
						oninput={(e) =>
							onUpdateOpportunity(opportunity.id, { description: e.currentTarget.value })}
						placeholder="What does this crew do? Call out skills needed, vibe, and perks."
					></textarea>
				</div>
			</div>

			<div class="mt-4 flex min-w-0">
				<button
					type="button"
					class="text-surface-700-300 hover:text-surface-950-50 inline-flex min-h-11 items-center gap-2 py-2 text-sm font-medium transition-colors"
					aria-expanded={Boolean(expandedSettings[opportunity.id])}
					aria-controls={`advanced-settings-${opportunity.id}`}
					onclick={() => toggleAdvanced(opportunity.id)}
				>
					{#if expandedSettings[opportunity.id]}
						<IconChevronUp class="h-4 w-4 shrink-0" />
						<span>Hide advanced role settings</span>
					{:else}
						<IconChevronDown class="h-4 w-4 shrink-0" />
						<span>Show advanced role settings</span>
					{/if}
				</button>
			</div>

			{#if expandedSettings[opportunity.id]}
				<div
					id={`advanced-settings-${opportunity.id}`}
					class="bg-surface-500/5 mt-4 grid min-w-0 grid-cols-1 gap-4 p-4 md:grid-cols-3"
				>
					<div class="flex min-w-0 flex-col gap-1.5">
						<label class="text-surface-800-200 text-sm font-medium" for={`min-${opportunity.id}`}
							>Min volunteers</label
						>
						<input
							id={`min-${opportunity.id}`}
							type="number"
							class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
							value={opportunity.minVolunteers}
							oninput={(e) =>
								onUpdateOpportunity(opportunity.id, { minVolunteers: e.currentTarget.value })}
							min="0"
						/>
					</div>
					<div class="flex min-w-0 flex-col gap-1.5">
						<label class="text-surface-800-200 text-sm font-medium" for={`max-${opportunity.id}`}
							>Max volunteers</label
						>
						<input
							id={`max-${opportunity.id}`}
							type="number"
							class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
							value={opportunity.maxVolunteers}
							oninput={(e) =>
								onUpdateOpportunity(opportunity.id, { maxVolunteers: e.currentTarget.value })}
							min="0"
							placeholder="Open capacity"
						/>
					</div>
					<div class="flex min-w-0 flex-col gap-1.5">
						<label
							class="text-surface-800-200 text-sm font-medium"
							for={`waitlist-${opportunity.id}`}>Waitlist limit</label
						>
						<input
							id={`waitlist-${opportunity.id}`}
							type="number"
							class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2"
							value={opportunity.waitlistLimit}
							oninput={(e) =>
								onUpdateOpportunity(opportunity.id, { waitlistLimit: e.currentTarget.value })}
							min="0"
							placeholder="Optional"
						/>
					</div>
					<div class="flex min-w-0 flex-col gap-1 md:col-span-3">
						<span class="text-surface-800-200 text-sm font-medium">Signups require approval?</span>
						<label
							for={`requires-approval-${opportunity.id}`}
							class="flex min-h-11 cursor-pointer items-center gap-3 text-sm"
						>
							<input
								id={`requires-approval-${opportunity.id}`}
								type="checkbox"
								checked={opportunity.requiresApproval}
								onchange={(e) =>
									onUpdateOpportunity(opportunity.id, {
										requiresApproval: e.currentTarget.checked
									})}
							/>
							<span class="text-surface-700-300">Manually review signups for this role</span>
						</label>
					</div>
					<div class="flex min-w-0 flex-col gap-1 md:col-span-3">
						<span class="text-surface-800-200 text-sm font-medium">Auto-confirm attendance?</span>
						<label
							for={`auto-confirm-${opportunity.id}`}
							class="flex min-h-11 cursor-pointer items-center gap-3 text-sm"
						>
							<input
								id={`auto-confirm-${opportunity.id}`}
								type="checkbox"
								checked={opportunity.autoConfirmAttendance}
								onchange={(e) =>
									onUpdateOpportunity(opportunity.id, {
										autoConfirmAttendance: e.currentTarget.checked
									})}
							/>
							<span class="text-surface-700-300"
								>Mark volunteers as 'attended' automatically when shift ends</span
							>
						</label>
					</div>
				</div>
			{/if}

			<div class="mt-8 min-w-0 space-y-4">
				<div class="flex items-center gap-4">
					<h4 class="text-surface-800-200 text-sm font-bold">Shifts</h4>
					<div class="bg-surface-500/20 h-px flex-grow"></div>
				</div>

				<div class="grid min-w-0 grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
					{#each opportunity.shifts as shift, shiftIdx (shift.id)}
						<div class="card preset-outlined-surface-500 relative flex min-w-0 flex-col gap-3 p-4">
							<div class="flex items-center justify-between">
								<p class="text-surface-600-400 text-xs font-semibold tracking-wider uppercase">
									Shift {shiftIdx + 1}
								</p>
								<button
									type="button"
									use:registerShiftRemoveButton={`${opportunity.id}:${shift.id}`}
									class="text-error-600 hover:text-error-400 grid size-11 shrink-0 place-items-center transition-colors"
									onclick={() => handleRemoveShift(opportunity.id, shift.id)}
									aria-label="Remove shift"
								>
									<IconTrash class="h-3.5 w-3.5" />
								</button>
							</div>

							<div class="flex min-w-0 flex-col gap-1.5">
								<label class="text-surface-800-200 text-xs font-medium" for={`start-${shift.id}`}
									>Starts</label
								>
								<input
									id={`start-${shift.id}`}
									type="datetime-local"
									class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-3 py-1.5 text-base sm:text-sm"
									value={shift.startsAt}
									oninput={(e) =>
										onUpdateShift(opportunity.id, shift.id, { startsAt: e.currentTarget.value })}
									onchange={(e) =>
										onUpdateShift(opportunity.id, shift.id, { startsAt: e.currentTarget.value })}
								/>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<label class="text-surface-800-200 text-xs font-medium" for={`end-${shift.id}`}
									>Ends</label
								>
								<input
									id={`end-${shift.id}`}
									type="datetime-local"
									class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-3 py-1.5 text-base sm:text-sm"
									value={shift.endsAt}
									oninput={(e) =>
										onUpdateShift(opportunity.id, shift.id, { endsAt: e.currentTarget.value })}
									onchange={(e) =>
										onUpdateShift(opportunity.id, shift.id, { endsAt: e.currentTarget.value })}
								/>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<label class="text-surface-800-200 text-xs font-medium" for={`cap-${shift.id}`}
									>Capacity</label
								>
								<input
									id={`cap-${shift.id}`}
									type="number"
									class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-3 py-1.5 text-base sm:text-sm"
									value={shift.capacity}
									oninput={(e) =>
										onUpdateShift(opportunity.id, shift.id, { capacity: e.currentTarget.value })}
									min="0"
									placeholder="Unlimited"
								/>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<label class="text-surface-800-200 text-xs font-medium" for={`notes-${shift.id}`}
									>Notes <span class="text-surface-600-400 font-normal">(optional)</span></label
								>
								<textarea
									id={`notes-${shift.id}`}
									class="textarea preset-tonal-surface min-h-16 w-full max-w-full min-w-0 px-3 py-1.5 text-base sm:text-sm"
									value={shift.notes}
									oninput={(e) =>
										onUpdateShift(opportunity.id, shift.id, { notes: e.currentTarget.value })}
									placeholder="Hand-offs, instructions..."></textarea>
							</div>
						</div>
					{/each}

					<button
						type="button"
						use:registerAddShiftButton={opportunity.id}
						class="border-surface-500/20 text-surface-600-400 hover:text-surface-800-200 hover:border-surface-500/40 flex min-h-24 min-w-0 flex-col items-center justify-center gap-2 border border-dashed p-4 transition-colors sm:min-h-[200px]"
						onclick={() => onAddShift(opportunity.id)}
					>
						<div class="bg-surface-500/10 p-2">
							<IconPlus class="h-5 w-5" />
						</div>
						<span class="text-sm font-medium">Add another shift</span>
					</button>
				</div>
			</div>
		</div>
	{/each}

	{#if opportunities.length === 0}
		<p class="text-surface-600-400 text-sm">
			No volunteer roles configured yet. Add a role to organize volunteer shifts and capacity.
		</p>
	{/if}

	<div class={opportunities.length > 0 ? 'border-surface-500/15 border-t pt-6' : ''}>
		<button
			type="button"
			bind:this={addRoleButtonEl}
			onclick={onAddOpportunity}
			class="btn preset-tonal-surface min-h-11 gap-2 font-medium"
		>
			<IconPlus class="h-4 w-4" />
			<span>Add role</span>
		</button>
	</div>
</div>
