<script lang="ts">
	import cities from './cities.json';
	import { getUsStateName } from '#lib/geo/usStates.js';
	import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	let query = $state('');
	let expanded = $state(false);
	function normalize(value: string) {
		return value
			.normalize('NFD')
			.replace(/\p{M}/gu, '')
			.toLowerCase()
			.replace(/[.,]/g, '')
			.replace(/\bsaint\b/g, 'st')
			.replace(/\s+/g, ' ')
			.trim();
	}
	const term = $derived(normalize(query));
	const isStateCode = $derived(
		term.length === 2 && cities.some(({ state }) => state.toLowerCase() === term)
	);
	const results = $derived(
		cities.filter(({ city, state }) => {
			const name = normalize(city);
			const code = state.toLowerCase();
			const full = normalize(getUsStateName(state) || state);
			return (
				(!isStateCode && name.includes(term)) ||
				code === term ||
				full === term ||
				term === name + ' ' + code ||
				term === name + ' ' + full
			);
		})
	);
	const limit = 5;
</script>

<div class="not-prose bg-surface-900 border-surface-800 border-2 p-4 sm:p-6">
	<label for="city-query" class="text-primary-500 text-xs font-black tracking-[.16em] uppercase"
		>City or state</label
	>
	<input
		id="city-query"
		type="search"
		autocomplete="off"
		placeholder="Try Phoenix, Oregon or NY"
		bind:value={query}
		oninput={() => (expanded = false)}
		class="border-surface-600 bg-surface-950 text-surface-50 focus:border-primary-500 mt-2 block w-full border-2 p-3 text-base"
	/>
	<p role="status" class="my-3 text-sm">
		{results.length
			? `${results.length} of ${cities.length} cities`
			: 'No match. Try the state or check the local directory below.'}
	</p>
	<ul class="m-0 list-none p-0">
		{#each results.slice(0, expanded ? results.length : limit) as entry (entry.city + entry.state)}
			<li class="border-surface-700 border-t py-4">
				<strong class="text-lg">{entry.city}, {entry.state}</strong>
				{#if entry.note}<p class="text-sm">{entry.note}</p>{/if}
				<div class="flex flex-wrap items-center gap-x-5 text-base">
					<a
						href={entry.url}
						class="inline-flex items-center gap-1"
						aria-label={`${entry.topic || 'City services'} for ${entry.city}, ${entry.state}`}
						>{entry.topic || 'City services'}<ArrowUpRight class="size-4" /></a
					>
					{#if entry.portal}<a href={entry.portal}>Request portal</a>{/if}
					{#if entry.phone}<a
							href={'tel:' +
								(entry.phone === '311' ? '311' : '+1' + entry.phone.replaceAll('-', ''))}
							>Call {entry.phone}{entry.phone === '311' ? ' locally' : ''}</a
						>{/if}
					{#if entry.email}<a href={'mailto:' + entry.email}>{entry.email}</a>{/if}
				</div>
			</li>
		{/each}
	</ul>
	{#if results.length > limit}
		<button
			type="button"
			class="hover:bg-primary-500 hover:text-surface-950 cursor-pointer border-2 px-4 py-2 font-bold"
			aria-expanded={expanded}
			onclick={() => (expanded = !expanded)}
			>{expanded ? 'Show fewer cities' : 'Show all ' + results.length + ' cities'}</button
		>
	{/if}
	<p class="mt-4 text-sm">
		For other locations or an unavailable link, <a href="https://www.usa.gov/local-governments"
			>find your local government</a
		> and ask for public works. Use 311 within the city it serves. Contacts checked December 2026.
	</p>
</div>

<style>
	a {
		color: var(--color-primary-500);
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	li a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
	}
</style>
