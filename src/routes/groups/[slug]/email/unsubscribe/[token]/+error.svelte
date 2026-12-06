<script>
	import { page } from '$app/state';

	const status = $derived(page.status || 404);
	const is404 = $derived(status === 404);
	const errorMessage = $derived(
		page.error?.message ||
			(is404
				? 'This unsubscribe link is invalid or belongs to a different group.'
				: 'Unsubscribe is temporarily unavailable. Please try again shortly.')
	);
</script>

<svelte:head>
	<title>{status} · Email unsubscribe | 3 Feet Please</title>
</svelte:head>

<section
	class="bg-surface-950 text-surface-50 border-surface-800 border-b-2 px-6 py-12 sm:px-10 lg:px-14 lg:py-16"
	aria-label="Unsubscribe error"
>
	<div class="mx-auto flex max-w-2xl flex-col gap-6">
		<div class="flex flex-col gap-2">
			<p class="text-warning-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
				Status {status} · Email preferences
			</p>
			<h1
				class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
			>
				{is404 ? 'Invalid unsubscribe link' : 'Unsubscribe unavailable'}
			</h1>
		</div>

		<div class="bg-surface-900 border-t-warning-500 flex flex-col gap-5 border-t-4 p-6">
			<p class="text-surface-200 m-0 text-sm leading-relaxed" role="alert">
				{errorMessage}
			</p>
			<div class="flex flex-wrap items-center gap-4">
				<a
					href="/groups"
					class="btn preset-filled-primary-500 min-h-11 px-7 py-4 text-sm font-black tracking-wide uppercase"
				>
					Browse Groups
				</a>
				<a
					href="/"
					class="text-primary-400 hover:text-surface-50 inline-flex min-h-11 items-center text-xs font-black tracking-[0.14em] uppercase underline underline-offset-4"
				>
					Return Home
				</a>
			</div>
		</div>
	</div>
</section>
