<script>
	import IconNewspaper from '@lucide/svelte/icons/newspaper';
	import GroupNewsArchiveView from '#lib/components/groups/GroupNewsArchiveView.svelte';

	let { data } = $props();

	const config = $derived(data.site.siteConfig);
	const isTbagSite = $derived(config?.site_variant === 'tbag');
</script>

<svelte:head>
	<title>{config.site_title} — Updates</title>
</svelte:head>

<div class="microsite-updates-page pb-16">
	<!-- Hero -->
	<section class="relative mx-auto max-w-7xl px-4 pt-6 md:px-6 md:pt-8">
		<div
			class="glass-card border-primary-500/20 from-primary-500/5 to-secondary-500/5 relative overflow-hidden rounded-2xl border bg-gradient-to-br p-6 md:p-8"
		>
			<div
				class="from-primary-500/10 via-secondary-500/5 to-tertiary-500/10 pointer-events-none absolute inset-0 bg-gradient-to-br"
			></div>
			<div class="relative">
				<div class="flex items-center gap-3">
					<div
						class="from-secondary-500 to-tertiary-500 flex h-10 w-10 items-center justify-center rounded-lg bg-gradient-to-br shadow-md"
					>
						<IconNewspaper class="h-5 w-5 text-white" />
					</div>
					<div>
						<p class="text-secondary-700-300 text-[10px] font-semibold tracking-[0.2em] uppercase">
							Updates archive
						</p>
						<h1 class="text-surface-950-50 text-xl font-bold tracking-tight md:text-2xl">
							News from {config.site_title}
						</h1>
					</div>
				</div>
				<p class="text-surface-600-400 mt-3 max-w-2xl text-sm">
					Announcements, route changes, volunteer asks, recaps, and public notes.
					<span class="text-surface-700-300 mt-2 block font-semibold">
						{data.totalCount || 0} archived updates{data.search ? ` matching “${data.search}”` : ''}
					</span>
				</p>
				<form class="mt-5 flex flex-col gap-2 sm:flex-row" method="GET">
					<label class="min-w-0 flex-1">
						<span class="sr-only">Search the updates archive</span>
						<input
							class="input min-h-11 w-full"
							name="q"
							value={data.search || ''}
							placeholder="Search the archive"
							autocomplete="off"
						/>
					</label>
					<button type="submit" class="btn preset-filled-primary-500 min-h-11">Search</button>
					{#if data.search}
						<a href="?" class="btn preset-tonal-surface min-h-11">Clear</a>
					{/if}
				</form>
			</div>
		</div>
	</section>

	<!-- Updates List -->
	<GroupNewsArchiveView
		variant="microsite"
		posts={data.posts}
		openPost={data.openPost}
		initialOpenSlug={data.initialOpenSlug}
		page={data.page}
		pageSize={data.pageSize}
		totalCount={data.totalCount}
		search={data.search}
		baseHref="?"
		publisherName={config.site_title}
		preferServerReadMinutes={false}
		allowSourceLink={!isTbagSite}
		showEmptySearchReset={true}
	/>
</div>

<style>
	/* Glass card uses the global class from +page.svelte */
	:global(.glass-card) {
		background: color-mix(in oklab, var(--color-surface-50) 70%, transparent);
		backdrop-filter: blur(20px);
		-webkit-backdrop-filter: blur(20px);
	}

	:global([data-color-mode='dark']) :global(.glass-card) {
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent);
	}

	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-950-50) {
		color: rgb(248 250 252 / 0.98) !important;
	}

	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-700-300),
	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-600-400),
	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-800-200) {
		color: rgb(226 232 240 / 0.76) !important;
	}

	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-secondary-700-300) {
		color: color-mix(in oklab, var(--color-secondary-300) 76%, white 24%) !important;
	}

	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.btn.preset-tonal-primary) {
		color: rgb(248 250 252 / 0.98);
		background: color-mix(in oklab, var(--color-primary-500) 28%, transparent);
	}

	:global(.microsite-shell[data-color-mode='dark'])
		.microsite-updates-page
		:global(.bg-surface-500\/10) {
		background: color-mix(in oklab, white 10%, transparent) !important;
	}

	:global(.microsite-shell[data-color-mode='dark']) .microsite-updates-page :global(.glass-card) {
		border-color: color-mix(in oklab, var(--color-surface-50) 12%, transparent);
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light'])
		.microsite-updates-page
		:global(.text-surface-950-50) {
		color: #153b4d !important;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light'])
		.microsite-updates-page
		:global(.text-surface-700-300),
	:global(.microsite-shell.site-tbag[data-color-mode='light'])
		.microsite-updates-page
		:global(.text-surface-600-400) {
		color: #4a6470 !important;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light']) .microsite-updates-page input {
		border-color: #2c6a7d;
		background: #f7faf8;
		color: #153b4d;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='dark']) .microsite-updates-page input {
		border-color: #6aaab2;
		background: #0a222c;
		color: #f4f7f5;
	}

	.microsite-updates-page :global(.btn.preset-filled-primary-500) {
		border: 2px solid light-dark(var(--color-surface-950), var(--color-primary-500));
	}

	.microsite-updates-page :global(.btn.preset-tonal-surface),
	.microsite-updates-page :global(.btn.preset-tonal-primary) {
		border: 1px solid
			var(--control-border-adaptive, light-dark(var(--color-surface-600), var(--color-surface-400)));
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light'])
		.microsite-updates-page
		:global(.btn.preset-filled-primary-500) {
		background: #155e75;
		border-color: #155e75;
		color: #ffffff;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='dark'])
		.microsite-updates-page
		:global(.btn.preset-filled-primary-500) {
		background: #8bc9cf;
		border-color: #8bc9cf;
		color: #0a222c;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='light'])
		.microsite-updates-page
		:global(.btn.preset-tonal-surface),
	:global(.microsite-shell.site-tbag[data-color-mode='light'])
		.microsite-updates-page
		:global(.btn.preset-tonal-primary) {
		border-color: #2c6a7d;
		color: #11333d;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='dark'])
		.microsite-updates-page
		:global(.btn.preset-tonal-surface),
	:global(.microsite-shell.site-tbag[data-color-mode='dark'])
		.microsite-updates-page
		:global(.btn.preset-tonal-primary) {
		border-color: #6aaab2;
		color: #eef7f5;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-950-50) {
		color: #f4f7f5 !important;
	}

	:global(.microsite-shell.site-tbag[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-700-300),
	:global(.microsite-shell.site-tbag[data-color-mode='dark'])
		.microsite-updates-page
		:global(.text-surface-600-400) {
		color: #c4d5d8 !important;
	}
</style>
