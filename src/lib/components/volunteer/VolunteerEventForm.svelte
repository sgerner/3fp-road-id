<script>
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSave from '@lucide/svelte/icons/save';
	import IconCheck from '@lucide/svelte/icons/check';
	import EventOverviewStep from './EventOverviewStep.svelte';
	import ScheduleStep from './ScheduleStep.svelte';
	import RolesStep from './RolesStep.svelte';
	import SignupQuestionsSection from './SignupQuestionsSection.svelte';
	import CommunicationsStep from './CommunicationsStep.svelte';

	/**
	 * @type {{
	 *   mode?: string,
	 *   id?: string,
	 *   eventDetails: Record<string, any>,
	 *   eventTypeOptions?: any[],
	 *   statusOptions?: any[],
	 *   timezoneOptions?: string[],
	 *   opportunityTypeOptions?: any[],
	 *   fieldTypeOptions?: any[],
	 *   emailTypeOptions?: any[],
	 *   hostGroups?: any[],
	 *   initialHostGroupId?: string,
	 *   sponsorshipGroupId?: string,
	 *   sponsorshipMessage?: string,
	 *   activeSponsorshipRequest?: any,
	 *   immediateSponsorshipMode?: boolean,
	 *   sponsorshipWarning?: string,
	 *   sponsorshipRetrying?: boolean,
	 *   eventId?: string,
	 *   currentEventTypeDescription?: string,
	 *   opportunities?: any[],
	 *   customQuestions?: any[],
	 *   eventEmails?: any[],
	 *   saving?: boolean,
	 *   saveIntent?: string,
	 *   saveError?: string,
	 *   saveSuccess?: string,
	 *   persistedStatus?: string,
	 *   isDirty?: boolean,
	 *   capacityOpen?: boolean,
	 *   rolesOpen?: boolean,
	 *   questionsOpen?: boolean,
	 *   remindersOpen?: boolean,
	 *   timezoneManuallySelected?: boolean,
	 *   onEventDetailsChange?: (patch: Record<string, any>) => any,
	 *   onHostGroupChange?: (groupId: string, options?: Record<string, any>) => any,
	 *   onSponsorshipChange?: (payload: { groupId: string, message: string }) => any,
	 *   onActiveSponsorshipRequestChange?: (request: any) => any,
	 *   onRetrySponsorship?: (() => any) | undefined,
	 *   onGroupClaimed?: (group: any) => any,
	 *   onAddOpportunity?: () => any,
	 *   onRemoveOpportunity?: (id: any) => any,
	 *   onUpdateOpportunity?: (id: any, patch: Record<string, any>) => any,
	 *   onAddShift?: (opportunityId: any) => any,
	 *   onRemoveShift?: (opportunityId: any, shiftId: any) => any,
	 *   onUpdateShift?: (opportunityId: any, shiftId: any, patch: Record<string, any>) => any,
	 *   onAddQuestion?: () => any,
	 *   onRemoveQuestion?: (id: any) => any,
	 *   onUpdateQuestion?: (id: any, patch: Record<string, any>) => any,
	 *   onAddEmail?: () => any,
	 *   onRemoveEmail?: (id: any) => any,
	 *   onUpdateEmail?: (id: any, patch: Record<string, any>) => any,
	 *   onSubmit?: () => any,
	 *   onSaveDraft?: () => any,
	 *   onSaveChanges?: () => any,
	 *   onUnpublish?: () => any
	 * }}
	 */
	let {
		mode = 'create',
		id = 'manual-builder',
		eventDetails,
		eventTypeOptions = [],
		statusOptions = [],
		timezoneOptions = [],
		opportunityTypeOptions = [],
		fieldTypeOptions = [],
		emailTypeOptions = [],
		hostGroups = [],
		initialHostGroupId = '',
		sponsorshipGroupId = '',
		sponsorshipMessage = '',
		activeSponsorshipRequest = null,
		immediateSponsorshipMode = false,
		sponsorshipWarning = '',
		sponsorshipRetrying = false,
		eventId = '',
		currentEventTypeDescription = '',
		opportunities = [],
		customQuestions = [],
		eventEmails = [],
		saving = false,
		saveIntent = 'publish',
		saveError = '',
		saveSuccess = '',
		persistedStatus = 'draft',
		isDirty = false,
		capacityOpen = $bindable(false),
		rolesOpen = $bindable(false),
		questionsOpen = $bindable(false),
		remindersOpen = $bindable(false),
		timezoneManuallySelected = $bindable(false),
		onEventDetailsChange = () => {},
		onHostGroupChange = () => {},
		onSponsorshipChange = () => {},
		onActiveSponsorshipRequestChange = () => {},
		onRetrySponsorship = undefined,
		onGroupClaimed = () => {},
		onAddOpportunity = () => {},
		onRemoveOpportunity = () => {},
		onUpdateOpportunity = () => {},
		onAddShift = () => {},
		onRemoveShift = () => {},
		onUpdateShift = () => {},
		onAddQuestion = () => {},
		onRemoveQuestion = () => {},
		onUpdateQuestion = () => {},
		onAddEmail = () => {},
		onRemoveEmail = () => {},
		onUpdateEmail = () => {},
		onSubmit = () => {},
		onSaveDraft = () => {},
		onSaveChanges = () => {},
		onUnpublish = () => {}
	} = $props();

	const isEditMode = $derived(mode === 'edit');
	const normalizedPersistedStatus = $derived(
		String(persistedStatus || eventDetails?.status || 'draft')
			.trim()
			.toLowerCase()
	);
	const isDraftStatus = $derived(normalizedPersistedStatus === 'draft');
	const isPublishedLifecycle = $derived(isEditMode && normalizedPersistedStatus === 'published');
	const isFormValid = $derived(
		Boolean(eventDetails?.title?.trim() && eventDetails?.eventTypeSlug && eventDetails?.eventStart)
	);

	const totalShifts = $derived(
		(opportunities ?? []).reduce((sum, opp) => sum + (opp?.shifts?.length ?? 0), 0)
	);

	const scheduledEmailCount = $derived(
		(eventEmails ?? []).filter(
			(email) => email && email.emailType !== 'immediate' && !email.lastSentAt
		).length
	);

	const capacitySummary = $derived.by(() => {
		const parts = [];
		const maxVal = String(eventDetails?.maxVolunteers ?? '').trim();
		parts.push(maxVal ? `Max ${maxVal}` : 'Open capacity');
		parts.push(eventDetails?.requireSignupApproval ? 'Approval required' : 'Auto-approve');
		parts.push(eventDetails?.waitlistEnabled ? 'Waitlist on' : 'No waitlist');
		return parts.join(' · ');
	});

	const rolesSummary = $derived.by(() => {
		const roleCount = opportunities?.length ?? 0;
		const roleLabel = `${roleCount} role${roleCount === 1 ? '' : 's'}`;
		const shiftLabel = `${totalShifts} shift${totalShifts === 1 ? '' : 's'}`;
		return `${roleLabel} · ${shiftLabel}`;
	});

	const questionsSummary = $derived.by(() => {
		const count = customQuestions?.length ?? 0;
		return count === 0 ? 'Optional' : `${count} question${count === 1 ? '' : 's'}`;
	});

	const remindersSummary = $derived.by(() => {
		return scheduledEmailCount === 0 ? 'None scheduled' : `${scheduledEmailCount} scheduled`;
	});
</script>

<div {id} class="min-w-0 space-y-6">
	{#if sponsorshipWarning}
		<div
			class="bg-warning-500 text-surface-950 flex min-w-0 flex-col gap-3 p-4 text-sm sm:flex-row sm:items-center sm:justify-between"
			role="alert"
		>
			<div class="min-w-0 space-y-1">
				<p class="m-0 font-black uppercase">
					Event saved under personal hosting — sponsorship request not sent
				</p>
				<p class="m-0 text-xs font-medium">{sponsorshipWarning}</p>
			</div>
			{#if onRetrySponsorship && sponsorshipGroupId}
				<button
					type="button"
					class="bg-surface-950 text-primary-500 hover:bg-surface-800 inline-flex min-h-11 shrink-0 items-center justify-center gap-2 px-4 py-2 text-xs font-black uppercase transition-colors disabled:opacity-60"
					disabled={sponsorshipRetrying || saving}
					onclick={onRetrySponsorship}
				>
					{#if sponsorshipRetrying}
						<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
						<span>Retrying…</span>
					{:else}
						<span>Retry sponsorship request</span>
					{/if}
				</button>
			{/if}
		</div>
	{/if}

	<!-- ── 1. Required & Core Event Details (Upfront) ── -->
	<section
		id="section-event-details"
		class="card border-surface-300-700 bg-surface-50-950/70 min-w-0 space-y-6 border p-4 sm:p-6"
	>
		<div class="min-w-0 space-y-1">
			<h2 class="!text-left text-xl font-semibold">Event details</h2>
			<p class="text-surface-600-400 text-sm">
				Required details to publish your event, plus a public summary and description.
			</p>
		</div>

		<EventOverviewStep
			{eventDetails}
			{eventTypeOptions}
			{statusOptions}
			{timezoneOptions}
			{hostGroups}
			{initialHostGroupId}
			{sponsorshipGroupId}
			{sponsorshipMessage}
			{activeSponsorshipRequest}
			{immediateSponsorshipMode}
			{eventId}
			showStatusField={isEditMode}
			{currentEventTypeDescription}
			{onEventDetailsChange}
			onTimezoneManualChange={() => {
				timezoneManuallySelected = true;
			}}
			{onHostGroupChange}
			{onSponsorshipChange}
			{onActiveSponsorshipRequestChange}
			{onGroupClaimed}
		/>
	</section>

	<!-- ── 2. Location & Contact (Upfront) ── -->
	<section
		id="section-location-contact"
		class="card border-surface-300-700 bg-surface-50-950/70 min-w-0 space-y-6 border p-4 sm:p-6"
	>
		<div class="min-w-0 space-y-1">
			<h2 class="!text-left text-xl font-semibold">Location &amp; contact</h2>
			<p class="text-surface-600-400 text-sm">
				Where volunteers meet and how they can reach the organizing crew.
			</p>
		</div>

		<ScheduleStep
			{eventDetails}
			{timezoneOptions}
			showDateTimeFields={false}
			bind:timezoneManuallySelected
			{onEventDetailsChange}
		/>
	</section>

	<!-- ── 3. Progressive Section: Capacity & Signup Rules ── -->
	<details
		id="section-capacity-rules"
		bind:open={capacityOpen}
		class="card border-surface-300-700 bg-surface-50-950/70 min-w-0 overflow-hidden border"
	>
		<summary
			class="hover:bg-surface-500/5 focus-visible:ring-primary-400 flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 px-4 py-4 transition-colors focus-visible:ring-2 focus-visible:outline-none sm:px-6 [&::-webkit-details-marker]:hidden"
		>
			<div class="min-w-0 space-y-0.5">
				<h2 class="!text-left text-lg font-semibold sm:text-xl">Capacity &amp; signup rules</h2>
				<p class="text-surface-600-400 text-xs sm:text-sm">
					Optional volunteer cap, host approval, and automated waitlist rules.
				</p>
			</div>
			<div class="flex shrink-0 items-center gap-3">
				<span class="chip preset-tonal-surface hidden text-xs sm:inline-flex">
					{capacitySummary}
				</span>
				{#if capacityOpen}
					<IconChevronUp class="text-surface-700-300 h-5 w-5 shrink-0" />
				{:else}
					<IconChevronDown class="text-surface-700-300 h-5 w-5 shrink-0" />
				{/if}
			</div>
		</summary>

		<div
			class="border-surface-500/15 grid min-w-0 grid-cols-1 gap-4 border-t p-4 sm:p-6 md:grid-cols-2"
		>
			<div class="flex min-w-0 flex-col gap-1.5 md:col-span-2">
				<label class="text-surface-800-200 text-sm font-medium" for="event-max-volunteers"
					>Max volunteers</label
				>
				<input
					id="event-max-volunteers"
					class="input preset-tonal-surface min-h-11 w-full max-w-full min-w-0 px-4 py-2 md:max-w-sm"
					type="number"
					value={eventDetails.maxVolunteers}
					oninput={(e) => onEventDetailsChange({ maxVolunteers: e.currentTarget.value })}
					min="0"
					placeholder="Leave blank for open capacity"
				/>
			</div>
			<div class="flex min-w-0 flex-col gap-1">
				<span class="text-surface-800-200 text-sm font-medium">Signup approval</span>
				<label
					for="event-require-approval"
					class="flex min-h-11 cursor-pointer items-center gap-3 text-sm"
				>
					<input
						type="checkbox"
						id="event-require-approval"
						checked={eventDetails.requireSignupApproval}
						onchange={(e) =>
							onEventDetailsChange({ requireSignupApproval: e.currentTarget.checked })}
					/>
					<span class="text-surface-700-300">Hold signups for host approval</span>
				</label>
			</div>
			<div class="flex min-w-0 flex-col gap-1">
				<span class="text-surface-800-200 text-sm font-medium">Waitlist</span>
				<label for="event-waitlist" class="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
					<input
						type="checkbox"
						id="event-waitlist"
						checked={eventDetails.waitlistEnabled}
						onchange={(e) => onEventDetailsChange({ waitlistEnabled: e.currentTarget.checked })}
					/>
					<span class="text-surface-700-300">Allow automated waitlist when full</span>
				</label>
			</div>
		</div>
	</details>

	<!-- ── 4. Progressive Section: Roles & Shifts ── -->
	<details
		id="section-roles-shifts"
		bind:open={rolesOpen}
		class="card border-surface-300-700 bg-surface-50-950/70 min-w-0 overflow-hidden border"
	>
		<summary
			class="hover:bg-surface-500/5 focus-visible:ring-primary-400 flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 px-4 py-4 transition-colors focus-visible:ring-2 focus-visible:outline-none sm:px-6 [&::-webkit-details-marker]:hidden"
		>
			<div class="min-w-0 space-y-0.5">
				<h2 class="!text-left text-lg font-semibold sm:text-xl">Roles &amp; shifts</h2>
				<p class="text-surface-600-400 text-xs sm:text-sm">
					Define volunteer crew roles, shift windows, and per-role capacity.
				</p>
			</div>
			<div class="flex shrink-0 items-center gap-3">
				<span class="chip preset-tonal-surface text-xs">{rolesSummary}</span>
				{#if rolesOpen}
					<IconChevronUp class="text-surface-700-300 h-5 w-5 shrink-0" />
				{:else}
					<IconChevronDown class="text-surface-700-300 h-5 w-5 shrink-0" />
				{/if}
			</div>
		</summary>

		<div class="border-surface-500/15 min-w-0 border-t p-4 sm:p-6">
			<RolesStep
				{opportunities}
				{opportunityTypeOptions}
				{onAddOpportunity}
				{onRemoveOpportunity}
				{onUpdateOpportunity}
				{onAddShift}
				{onRemoveShift}
				{onUpdateShift}
			/>
		</div>
	</details>

	<!-- ── 5. Progressive Section: Signup Questions ── -->
	<details
		id="section-signup-questions"
		bind:open={questionsOpen}
		class="card border-surface-300-700 bg-surface-50-950/70 min-w-0 overflow-hidden border"
	>
		<summary
			class="hover:bg-surface-500/5 focus-visible:ring-primary-400 flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 px-4 py-4 transition-colors focus-visible:ring-2 focus-visible:outline-none sm:px-6 [&::-webkit-details-marker]:hidden"
		>
			<div class="min-w-0 space-y-0.5">
				<h2 class="!text-left text-lg font-semibold sm:text-xl">Signup questions</h2>
				<p class="text-surface-600-400 text-xs sm:text-sm">
					Custom intake fields asked when volunteers register for this event.
				</p>
			</div>
			<div class="flex shrink-0 items-center gap-3">
				<span class="chip preset-tonal-surface text-xs">{questionsSummary}</span>
				{#if questionsOpen}
					<IconChevronUp class="text-surface-700-300 h-5 w-5 shrink-0" />
				{:else}
					<IconChevronDown class="text-surface-700-300 h-5 w-5 shrink-0" />
				{/if}
			</div>
		</summary>

		<div class="border-surface-500/15 min-w-0 border-t p-4 sm:p-6">
			<SignupQuestionsSection
				{customQuestions}
				{opportunities}
				{fieldTypeOptions}
				showHeader={false}
				{onAddQuestion}
				{onRemoveQuestion}
				{onUpdateQuestion}
			/>
		</div>
	</details>

	<!-- ── 6. Progressive Section: Scheduled Reminders ── -->
	<details
		id="section-scheduled-reminders"
		bind:open={remindersOpen}
		class="card border-surface-300-700 bg-surface-50-950/70 min-w-0 overflow-hidden border"
	>
		<summary
			class="hover:bg-surface-500/5 focus-visible:ring-primary-400 flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 px-4 py-4 transition-colors focus-visible:ring-2 focus-visible:outline-none sm:px-6 [&::-webkit-details-marker]:hidden"
		>
			<div class="min-w-0 space-y-0.5">
				<h2 class="!text-left text-lg font-semibold sm:text-xl">Scheduled reminders</h2>
				<p class="text-surface-600-400 text-xs sm:text-sm">
					Automated reminder and follow-up email templates scheduled around the event.
				</p>
			</div>
			<div class="flex shrink-0 items-center gap-3">
				<span class="chip preset-tonal-surface text-xs">{remindersSummary}</span>
				{#if remindersOpen}
					<IconChevronUp class="text-surface-700-300 h-5 w-5 shrink-0" />
				{:else}
					<IconChevronDown class="text-surface-700-300 h-5 w-5 shrink-0" />
				{/if}
			</div>
		</summary>

		<div class="border-surface-500/15 min-w-0 border-t p-4 sm:p-6">
			<CommunicationsStep
				showCustomQuestionsSection={false}
				showScheduledEmailsSection={true}
				showSectionHeaders={false}
				showHostNotifications={false}
				showSentHistory={false}
				showImmediateEmailOption={false}
				showAiComposer={false}
				{eventEmails}
				{eventDetails}
				{opportunities}
				{fieldTypeOptions}
				{emailTypeOptions}
				{onAddEmail}
				{onRemoveEmail}
				{onUpdateEmail}
			/>
		</div>
	</details>

	<!-- ── Normal-Flow Save Feedback & Mobile Helper Copy ── -->
	{#if saveError}
		<p
			role="alert"
			class="border-error-500 bg-error-500/10 text-error-800-200 m-0 border-l-4 p-3 text-sm"
		>
			{saveError}
		</p>
	{/if}
	{#if saveSuccess}
		<p
			role="status"
			class="border-success-500 bg-success-500/10 text-success-800-200 m-0 border-l-4 p-3 text-sm"
		>
			{saveSuccess}
		</p>
	{/if}

	<div
		id="volunteer-form-status-note"
		class="border-surface-300-700 bg-surface-50-950/70 min-w-0 space-y-0.5 border p-3 text-sm sm:hidden"
	>
		{#if isEditMode}
			<p class="text-surface-800-200 m-0 flex items-center gap-2 font-medium">
				{#if saving}
					<IconLoader class="text-primary-600-400 h-4 w-4 shrink-0 motion-safe:animate-spin" />
					<span>
						{#if saveIntent === 'draft'}
							Saving draft…
						{:else if saveIntent === 'unpublish'}
							Unpublishing event…
						{:else if saveIntent === 'publish' && normalizedPersistedStatus !== 'published'}
							Publishing event…
						{:else}
							Saving changes…
						{/if}
					</span>
				{:else if isDirty}
					<span>Unsaved changes — save explicitly when ready</span>
				{:else}
					<IconCheck class="text-success-600-400 h-4 w-4 shrink-0" />
					<span>All changes saved</span>
				{/if}
			</p>
			<p class="text-surface-600-400 m-0 text-xs">
				Current status: <strong class="text-surface-800-200 capitalize"
					>{normalizedPersistedStatus}</strong
				>
				{#if isPublishedLifecycle && eventDetails?.status && eventDetails.status !== normalizedPersistedStatus}
					<span>
						· Pending status change to
						<strong class="text-surface-800-200 capitalize">{eventDetails.status}</strong>
					</span>
				{/if}
			</p>
		{:else if isFormValid}
			<p class="text-surface-800-200 m-0 font-medium">Ready to publish</p>
			<p class="text-surface-600-400 m-0 text-xs">
				Publish immediately or save a draft — optional sections can be updated anytime.
			</p>
		{:else}
			<p class="text-surface-800-200 m-0 font-medium">Complete required fields to publish</p>
			<p class="text-surface-600-400 m-0 text-xs">
				Enter an event title and start date/time at the top of the form.
			</p>
		{/if}
	</div>

	<!-- ── Compact Persistent Action Bar ── -->
	<div
		id="volunteer-form-action-bar"
		class="card border-primary-500 bg-surface-50-950 sticky bottom-0 z-20 min-w-0 border-2 px-3 py-2 sm:bottom-3 sm:p-4 md:mr-32 2xl:mr-0"
	>
		<div class="flex min-w-0 items-center justify-between gap-2 sm:gap-3">
			<div class="hidden min-w-0 space-y-0.5 text-sm sm:block">
				{#if isEditMode}
					<p class="text-surface-800-200 m-0 flex items-center gap-2 font-medium">
						{#if saving}
							<IconLoader class="text-primary-600-400 h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>
								{#if saveIntent === 'draft'}
									Saving draft…
								{:else if saveIntent === 'unpublish'}
									Unpublishing event…
								{:else if saveIntent === 'publish' && normalizedPersistedStatus !== 'published'}
									Publishing event…
								{:else}
									Saving changes…
								{/if}
							</span>
						{:else if isDirty}
							<span>Unsaved changes — save explicitly when ready</span>
						{:else}
							<IconCheck class="text-success-600-400 h-4 w-4 shrink-0" />
							<span>All changes saved</span>
						{/if}
					</p>
					<p class="text-surface-600-400 m-0 text-xs">
						Current status: <strong class="text-surface-800-200 capitalize"
							>{normalizedPersistedStatus}</strong
						>
						{#if isPublishedLifecycle && eventDetails?.status && eventDetails.status !== normalizedPersistedStatus}
							<span>
								· Pending status change to
								<strong class="text-surface-800-200 capitalize">{eventDetails.status}</strong>
							</span>
						{/if}
					</p>
				{:else if isFormValid}
					<p class="text-surface-800-200 m-0 font-medium">Ready to publish</p>
					<p class="text-surface-600-400 m-0 text-xs">
						Publish immediately or save a draft — optional sections can be updated anytime.
					</p>
				{:else}
					<p class="text-surface-800-200 m-0 font-medium">Complete required fields to publish</p>
					<p class="text-surface-600-400 m-0 text-xs">
						Enter an event title and start date/time at the top of the form.
					</p>
				{/if}
			</div>

			<div
				class="flex w-full min-w-0 items-center gap-1.5 sm:w-auto sm:flex-wrap sm:justify-end sm:gap-2"
			>
				{#if !isEditMode || isDraftStatus}
					<button
						type="button"
						class="btn preset-outlined-surface-500 flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 px-2.5 py-2 text-xs whitespace-nowrap sm:flex-initial sm:gap-2 sm:px-4 sm:text-sm"
						onclick={onSaveDraft}
						disabled={saving || !isFormValid}
					>
						{#if saving && saveIntent === 'draft'}
							<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>Saving draft…</span>
						{:else}
							<IconSave class="hidden h-4 w-4 shrink-0 sm:inline" />
							<span>Save draft</span>
						{/if}
					</button>
					<button
						type="button"
						class="btn preset-filled-primary-500 flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs whitespace-nowrap sm:flex-initial sm:gap-2 sm:px-4 sm:text-sm"
						onclick={onSubmit}
						disabled={saving || !isFormValid}
					>
						{#if saving && saveIntent === 'publish'}
							<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>Publishing…</span>
						{:else}
							<span>Publish event</span>
						{/if}
					</button>
				{:else if isPublishedLifecycle}
					<button
						type="button"
						class="btn preset-outlined-surface-500 flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 px-2.5 py-2 text-xs whitespace-nowrap sm:flex-initial sm:gap-2 sm:px-4 sm:text-sm"
						onclick={onUnpublish}
						disabled={saving || !isFormValid}
					>
						{#if saving && saveIntent === 'unpublish'}
							<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>Unpublishing…</span>
						{:else}
							<span>Unpublish to draft</span>
						{/if}
					</button>
					<button
						type="button"
						class="btn preset-filled-primary-500 flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs whitespace-nowrap sm:flex-initial sm:gap-2 sm:px-4 sm:text-sm"
						onclick={onSaveChanges}
						disabled={saving || !isFormValid}
					>
						{#if saving && saveIntent === 'save'}
							<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>Saving changes…</span>
						{:else}
							<IconSave class="hidden h-4 w-4 shrink-0 sm:inline" />
							<span>Save changes</span>
						{/if}
					</button>
				{:else}
					<button
						type="button"
						class="btn preset-outlined-surface-500 flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 px-2.5 py-2 text-xs whitespace-nowrap sm:flex-initial sm:gap-2 sm:px-4 sm:text-sm"
						onclick={onSubmit}
						disabled={saving || !isFormValid}
					>
						{#if saving && saveIntent === 'publish'}
							<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>Publishing…</span>
						{:else}
							<span>Publish event</span>
						{/if}
					</button>
					<button
						type="button"
						class="btn preset-filled-primary-500 flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs whitespace-nowrap sm:flex-initial sm:gap-2 sm:px-4 sm:text-sm"
						onclick={onSaveChanges}
						disabled={saving || !isFormValid}
					>
						{#if saving && saveIntent === 'save'}
							<IconLoader class="h-4 w-4 shrink-0 motion-safe:animate-spin" />
							<span>Saving changes…</span>
						{:else}
							<IconSave class="hidden h-4 w-4 shrink-0 sm:inline" />
							<span>Save changes</span>
						{/if}
					</button>
				{/if}
			</div>
		</div>
	</div>
</div>
