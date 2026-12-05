<script>
	/** @type {Record<string, any>} */
	let { data, form } = $props();

	const group = $derived(data?.group ?? null);
	const groupName = $derived(group?.name || 'this group');
	const groupSlug = $derived(group?.slug || '');
	const studioHref = $derived(
		data?.studioHref ||
			(groupSlug ? `/groups/${encodeURIComponent(groupSlug)}/manage/membership?view=program` : '')
	);
	const groupHref = $derived(groupSlug ? `/groups/${encodeURIComponent(groupSlug)}` : '/groups');
	const isAuthenticated = $derived(Boolean(data?.isAuthenticated ?? data?.user));
	const isOwner = $derived(Boolean(data?.isOwner));
	const paymentEmailsEnabled = $derived(
		typeof form?.paymentEmailsEnabled === 'boolean'
			? form.paymentEmailsEnabled
			: typeof form?.unsubscribed === 'boolean'
				? !form.unsubscribed
				: data?.paymentEmailsEnabled !== false
	);
</script>

<svelte:head>
	<title>{group?.name ? `${group.name} · ` : ''}Membership payment emails | 3 Feet Please</title>
</svelte:head>

<section
	class="bg-surface-950 text-surface-50 border-surface-800 border-b-2 px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
>
	<div class="mx-auto flex max-w-2xl flex-col gap-6">
		<div class="flex flex-col gap-2">
			<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Owner email preferences · {groupName}
			</p>
			<h1
				class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
			>
				Membership payment alerts
			</h1>
			<p class="text-surface-300 m-0 text-base leading-relaxed">
				Manage owner notification emails for member payments, renewals, and billing issues in
				<strong class="text-surface-50 font-bold">{groupName}</strong>.
			</p>
		</div>

		{#if form?.error}
			<div class="bg-error-500 text-surface-950 p-4 text-sm font-black uppercase" role="alert">
				{form.error}
			</div>
		{/if}

		{#if !isAuthenticated}
			<div class="bg-surface-900 border-t-primary-500 flex flex-col gap-4 border-t-4 p-6">
				<p class="text-surface-200 m-0 text-sm leading-relaxed">
					Sign in with your group owner account for <strong class="text-surface-50"
						>{groupName}</strong
					>
					to check your current payment alert status or update this email preference.
				</p>
				<div class="flex flex-wrap items-center gap-4">
					<button
						class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
						type="button"
						onclick={() => window.dispatchEvent(new CustomEvent('open-login'))}
					>
						Sign in
					</button>
					{#if studioHref}
						<a
							href={studioHref}
							class="text-primary-400 hover:text-surface-50 inline-flex min-h-11 items-center text-xs font-black tracking-[0.14em] uppercase underline underline-offset-4"
						>
							Open Membership Studio
						</a>
					{/if}
				</div>
			</div>
		{:else if !isOwner}
			<div class="bg-surface-900 border-t-warning-500 flex flex-col gap-4 border-t-4 p-6">
				<p class="text-surface-200 m-0 text-sm leading-relaxed">
					Only owners of <strong class="text-surface-50">{groupName}</strong> receive and manage owner
					membership payment alert emails.
				</p>
				<div class="flex flex-wrap items-center gap-4">
					<a
						href={groupHref}
						class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
					>
						Back to {groupName}
					</a>
					{#if studioHref}
						<a
							href={studioHref}
							class="text-primary-400 hover:text-surface-50 inline-flex min-h-11 items-center text-xs font-black tracking-[0.14em] uppercase underline underline-offset-4"
						>
							Open Membership Studio
						</a>
					{/if}
				</div>
			</div>
		{:else}
			<div class="bg-surface-900 border-t-secondary-500 flex flex-col gap-5 border-t-4 p-6">
				<div class="flex flex-wrap items-center justify-between gap-3">
					<span class="text-surface-300 text-xs font-bold tracking-[0.18em] uppercase">
						Current status for {groupName}
					</span>
					<span
						class={`px-3 py-1 text-xs font-black tracking-[0.16em] uppercase ${
							paymentEmailsEnabled
								? 'bg-success-500 text-surface-950'
								: 'bg-warning-500 text-surface-950'
						}`}
					>
						{paymentEmailsEnabled ? 'Payment alerts active' : 'Payment alerts muted'}
					</span>
				</div>

				{#if form?.updated || form?.unsubscribed !== undefined}
					<p
						class="bg-surface-950 border-l-primary-500 text-surface-50 m-0 border-l-4 p-4 text-sm leading-relaxed font-semibold"
						role="status"
					>
						{#if paymentEmailsEnabled}
							Membership payment alert emails are re-enabled for {groupName}.
						{:else}
							You’re unsubscribed from membership payment alert emails for {groupName}.
						{/if}
					</p>
				{:else}
					<p class="text-surface-200 m-0 text-sm leading-relaxed">
						{#if paymentEmailsEnabled}
							You currently receive owner emails when memberships are paid, renewed, or encounter
							billing issues for {groupName}. Confirm below to turn them off.
						{:else}
							Owner membership payment alert emails are currently muted for {groupName}. You can
							re-enable them anytime below or in Membership Studio.
						{/if}
					</p>
				{/if}

				<div class="flex flex-wrap items-center gap-4">
					<form method="POST">
						<input type="hidden" name="enabled" value={paymentEmailsEnabled ? 'false' : 'true'} />
						<button
							class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
							type="submit"
						>
							{paymentEmailsEnabled
								? 'Unsubscribe from payment alerts'
								: 'Re-enable payment alerts'}
						</button>
					</form>

					{#if studioHref}
						<a
							href={studioHref}
							class="text-primary-400 hover:text-surface-50 inline-flex min-h-11 items-center text-xs font-black tracking-[0.14em] uppercase underline underline-offset-4"
						>
							Manage in Membership Studio
						</a>
					{/if}
				</div>
			</div>
		{/if}
	</div>
</section>
