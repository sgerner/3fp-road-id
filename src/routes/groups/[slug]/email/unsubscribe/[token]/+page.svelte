<script>
	/** @type {Record<string, any>} */
	let { data, form } = $props();

	const group = $derived(form?.group ?? data?.group ?? null);
	const groupName = $derived(group?.name || 'this group');
	const isNotFound = $derived(Boolean(form?.notFound));
	const isUnsubscribed = $derived(Boolean(form?.unsubscribed || data?.alreadyUnsubscribed));
	const returnHref = $derived(
		form?.returnHref ||
			data?.returnHref ||
			(group?.slug ? `/groups/${encodeURIComponent(group.slug)}` : '/groups')
	);
	const returnLabel = $derived(form?.returnLabel || data?.returnLabel || `Back to ${groupName}`);
</script>

<svelte:head>
	<title
		>{group?.name && !isNotFound ? `${group.name} · ` : ''}Email unsubscribe | 3 Feet Please</title
	>
</svelte:head>

<section
	class="bg-surface-950 text-surface-50 border-surface-800 border-b-2 px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
>
	<div class="mx-auto flex max-w-2xl flex-col gap-6">
		{#if isNotFound}
			<div class="flex flex-col gap-2">
				<p class="text-warning-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Invalid unsubscribe link
				</p>
				<h1
					class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
				>
					Link not found
				</h1>
			</div>

			<div class="bg-surface-900 border-t-warning-500 flex flex-col gap-5 border-t-4 p-6">
				<p class="text-surface-200 m-0 text-sm leading-relaxed" role="alert">
					{form?.error || 'This unsubscribe link is invalid or belongs to a different group.'}
				</p>
				<div class="flex flex-wrap items-center gap-4">
					<a
						href="/groups"
						class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
					>
						Browse Groups
					</a>
				</div>
			</div>
		{:else if isUnsubscribed}
			<div class="flex flex-col gap-2">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Newsletter preferences · {groupName}
				</p>
				<h1
					class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
				>
					You’re unsubscribed
				</h1>
			</div>

			<div class="bg-surface-900 border-t-primary-500 flex flex-col gap-5 border-t-4 p-6">
				<p
					class="bg-surface-950 border-l-primary-500 text-surface-50 m-0 border-l-4 p-4 text-sm leading-relaxed font-semibold"
					role="status"
				>
					You will no longer receive newsletter and campaign emails from {groupName}.
				</p>
				<div class="flex flex-wrap items-center gap-4">
					<a
						href={returnHref}
						class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
					>
						{returnLabel}
					</a>
					{#if returnHref !== '/groups'}
						<a
							href="/groups"
							class="text-primary-400 hover:text-surface-50 inline-flex min-h-11 items-center text-xs font-black tracking-[0.14em] uppercase underline underline-offset-4"
						>
							Browse all groups
						</a>
					{/if}
				</div>
			</div>
		{:else}
			<div class="flex flex-col gap-2">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Newsletter preferences · {groupName}
				</p>
				<h1
					class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
				>
					Unsubscribe from {groupName}
				</h1>
				<p class="text-surface-300 m-0 text-base leading-relaxed">
					Confirm below to stop receiving newsletter and campaign emails from
					<strong class="text-surface-50 font-bold">{groupName}</strong>.
				</p>
			</div>

			{#if form?.error}
				<div class="bg-error-500 text-surface-950 p-4 text-sm font-black uppercase" role="alert">
					{form.error}
				</div>
			{/if}

			<div class="bg-surface-900 border-t-secondary-500 flex flex-col gap-5 border-t-4 p-6">
				<p class="text-surface-200 m-0 text-sm leading-relaxed">
					Opening this link did not change your subscription yet. Select
					<strong class="text-surface-50">Unsubscribe</strong> to confirm.
				</p>
				<div class="flex flex-wrap items-center gap-4">
					<form method="POST">
						<button
							class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
							type="submit"
						>
							Unsubscribe
						</button>
					</form>
					<a
						href={returnHref}
						class="text-primary-400 hover:text-surface-50 inline-flex min-h-11 items-center text-xs font-black tracking-[0.14em] uppercase underline underline-offset-4"
					>
						{returnLabel}
					</a>
				</div>
			</div>
		{/if}
	</div>
</section>
