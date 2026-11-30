<script>
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconRotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import IconSearch from '@lucide/svelte/icons/search';
	import IconX from '@lucide/svelte/icons/x';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import {
		THREE_FEET_LAWS,
		THREE_FEET_LAWS_LAST_REVIEWED,
		THREE_FEET_LAWS_NATIONAL_SOURCES,
		THREE_FEET_LAWS_SOURCE_FILE,
		computeSafePassingLawCounts,
		filterSafePassingLaws,
		getSafePassingLawSources,
		getSafePassingLawStatusLabel
	} from '#lib/laws/safePassingLaws.js';

	/**
	 * @typedef {import('#lib/laws/safePassingLaws.js').SafePassingLawEntry} SafePassingLawEntry
	 * @typedef {import('#lib/laws/safePassingLaws.js').SafePassingLawStatusFilter} SafePassingLawStatusFilter
	 */

	/**
	 * @type {{
	 *   entries?: readonly SafePassingLawEntry[],
	 *   query?: string,
	 *   statusFilter?: SafePassingLawStatusFilter,
	 *   variant?: 'learn' | 'microsite',
	 *   onFilterChange?: ((next: { query: string, statusFilter: SafePassingLawStatusFilter }) => void) | null
	 * }}
	 */
	let {
		entries = THREE_FEET_LAWS,
		query = $bindable(''),
		statusFilter = $bindable(/** @type {SafePassingLawStatusFilter} */ ('all')),
		variant = 'learn',
		onFilterChange = null
	} = $props();

	const counts = $derived(computeSafePassingLawCounts(entries));
	const filteredLaws = $derived(
		filterSafePassingLaws(entries, {
			query,
			status: statusFilter
		})
	);
	const hasActiveFilters = $derived(Boolean(query.trim()) || statusFilter !== 'all');

	/** @type {Array<{ value: SafePassingLawStatusFilter, label: string, micrositeLabel: string, countKey: 'all' | 'rule' | 'noSpecificLaw' }>} */
	const filterOptions = [
		{ value: 'all', label: 'All jurisdictions', micrositeLabel: 'All', countKey: 'all' },
		{
			value: 'rule',
			label: 'Passing rule',
			micrositeLabel: 'Passing rule',
			countKey: 'rule'
		},
		{
			value: 'no-specific-law',
			label: 'No specific distance',
			micrositeLabel: 'No specific distance',
			countKey: 'noSpecificLaw'
		}
	];

	/**
	 * @param {string} nextQuery
	 */
	function updateQuery(nextQuery) {
		query = nextQuery;
		onFilterChange?.({ query: nextQuery, statusFilter });
	}

	/**
	 * @param {SafePassingLawStatusFilter} nextStatus
	 */
	function updateStatus(nextStatus) {
		statusFilter = nextStatus;
		onFilterChange?.({ query, statusFilter: nextStatus });
	}

	function resetFilters() {
		query = '';
		statusFilter = 'all';
		onFilterChange?.({ query: '', statusFilter: 'all' });
	}

	/**
	 * @param {number} index
	 * @returns {boolean}
	 */
	function shouldOpenEntry(index) {
		if (Boolean(query.trim()) && filteredLaws.length <= 5) {
			return true;
		}
		return index === 0;
	}
</script>

{#if variant === 'microsite'}
	<div class="laws-directory-controls">
		<label class="laws-directory-search">
			<span class="sr-only">Search state laws</span>
			<IconSearch class="h-4 w-4 shrink-0" />
			<input
				type="search"
				placeholder="Search a state, statute, or keyword"
				aria-label="Search a state, statute, or keyword"
				value={query}
				oninput={(event) => updateQuery(event.currentTarget.value)}
			/>
			{#if query}
				<button type="button" aria-label="Clear law search" onclick={() => updateQuery('')}
					>×</button
				>
			{/if}
		</label>
		<div class="laws-directory-filters" aria-label="Filter state laws">
			{#each filterOptions as option (option.value)}
				<button
					type="button"
					class:active={statusFilter === option.value}
					aria-pressed={statusFilter === option.value}
					onclick={() => updateStatus(option.value)}
				>
					{option.micrositeLabel} <span>{counts[option.countKey]}</span>
				</button>
			{/each}
		</div>
	</div>

	<div class="laws-directory-summary" aria-live="polite">
		<span
			>{filteredLaws.length}
			{filteredLaws.length === 1 ? 'jurisdiction' : 'jurisdictions'} · Last reviewed {THREE_FEET_LAWS_LAST_REVIEWED}</span
		>
		<span class="laws-directory-summary-sources">
			Sources:
			{#each THREE_FEET_LAWS_NATIONAL_SOURCES.slice(0, 2) as refSource, refIdx (refSource.url)}
				<a href={refSource.url} target="_blank" rel="noopener noreferrer">{refSource.label}</a
				>{refIdx < 1 ? ' · ' : ''}
			{/each}
		</span>
	</div>

	{#if filteredLaws.length}
		<div class="laws-directory-list">
			{#each filteredLaws as law, index (law.state)}
				<details class="law-entry" open={shouldOpenEntry(index)}>
					<summary class="law-entry-summary">
						<span class="law-entry-state">{law.state}</span>
						<span class="law-entry-distance">{law.distance}</span>
						<span class="law-entry-status">{getSafePassingLawStatusLabel(law.status)}</span>
						<span class="law-entry-chevron" aria-hidden="true">⌄</span>
					</summary>
					<div class="law-entry-detail">
						<p class="law-entry-summary-copy">{law.summary}</p>
						<div class="law-entry-meta">
							<div>
								<span>Statute or search term</span>
								<strong>{law.statute}</strong>
							</div>
							{#if law.passed}
								<div>
									<span>Listed as passed</span>
									<strong>{law.passed}</strong>
								</div>
							{/if}
							{#if law.ranking}
								<div>
									<span>Workbook ranking</span>
									<strong>#{law.ranking}</strong>
								</div>
							{/if}
						</div>
						<div class="law-entry-sources">
							{#each getSafePassingLawSources(law) as source (source.url)}
								<a
									href={source.url}
									target="_blank"
									rel="noopener noreferrer"
									class="law-entry-source"
								>
									<span>{source.label}</span>
									<IconExternalLink class="h-4 w-4 shrink-0" />
								</a>
							{/each}
						</div>
					</div>
				</details>
			{/each}
		</div>
	{:else}
		<div class="laws-directory-empty">
			<IconSearch class="h-5 w-5" />
			<p>No states match “{query}”.</p>
			<button type="button" class="btn preset-tonal-surface min-h-11" onclick={resetFilters}>
				Show all states
			</button>
		</div>
	{/if}

	<p class="laws-directory-disclaimer">
		Last reviewed in {THREE_FEET_LAWS_LAST_REVIEWED} (compiled from {THREE_FEET_LAWS_SOURCE_FILE}:
		{counts.rule} specific passing rules and {counts.noSpecificLaw} general-care standards as of
		{THREE_FEET_LAWS_LAST_REVIEWED}). Traffic laws change and may be interpreted differently by
		jurisdiction. Confirm current statutory text with each state’s linked source, the
		<a href={THREE_FEET_LAWS_NATIONAL_SOURCES[0].url} target="_blank" rel="noopener noreferrer"
			>{THREE_FEET_LAWS_NATIONAL_SOURCES[0].label}</a
		>, and
		<a href={THREE_FEET_LAWS_NATIONAL_SOURCES[1].url} target="_blank" rel="noopener noreferrer"
			>{THREE_FEET_LAWS_NATIONAL_SOURCES[1].label}</a
		>; this page is educational information, not legal advice.
	</p>
{:else}
	<!-- COMPACT FILTER TOOLBAR (Lane Lines) -->
	<div
		class="bg-surface-900 border-surface-800 border-b-2 px-6 py-5 sm:px-10 lg:px-12"
		role="region"
		aria-label="Search and filter state safe-passing laws"
	>
		<div class="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
			<div class="flex-1">
				<label
					for="learn-safe-passing-search"
					class="text-surface-200 mb-2 block text-xs font-bold tracking-[0.2em] uppercase"
				>
					Search by state, statute citation, passing distance, or keyword
				</label>
				<div class="border-surface-500 bg-surface-950 flex min-h-11 items-center border">
					<span class="text-primary-500 flex items-center pl-3.5" aria-hidden="true">
						<IconSearch class="h-4 w-4" />
					</span>
					<input
						id="learn-safe-passing-search"
						type="search"
						class="text-surface-50 placeholder:text-surface-400 min-h-11 w-full min-w-0 border-0 bg-transparent px-3 py-2 text-base focus:outline-none sm:text-sm"
						placeholder="Try Pennsylvania, 75 Pa.C.S. § 3303, 4 feet, or change lanes"
						value={query}
						oninput={(event) => updateQuery(event.currentTarget.value)}
					/>
					{#if query}
						<button
							type="button"
							class="text-surface-300 hover:bg-surface-800 hover:text-surface-50 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center transition"
							aria-label="Clear search query"
							onclick={() => updateQuery('')}
						>
							<IconX class="h-4 w-4" />
						</button>
					{/if}
				</div>
			</div>

			<div class="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by law status">
				{#each filterOptions as option (option.value)}
					<button
						type="button"
						aria-pressed={statusFilter === option.value}
						onclick={() => updateStatus(option.value)}
						class={`inline-flex min-h-11 items-center gap-2 border px-3.5 py-2 text-xs font-black tracking-wider uppercase transition ${
							statusFilter === option.value
								? 'border-primary-500 bg-primary-500 text-surface-950'
								: 'border-surface-500 bg-surface-950 text-surface-200 hover:border-primary-500 hover:text-surface-50'
						}`}
					>
						<span>{option.label}</span>
						<span
							class={`px-1.5 py-0.5 text-[11px] font-black tabular-nums ${
								statusFilter === option.value
									? 'bg-surface-950 text-primary-500'
									: 'bg-surface-800 text-surface-200'
							}`}
						>
							{counts[option.countKey]}
						</span>
					</button>
				{/each}
				{#if hasActiveFilters}
					<button
						type="button"
						onclick={resetFilters}
						class="border-surface-500 bg-surface-950 text-surface-200 hover:border-tertiary-500 hover:text-tertiary-400 inline-flex min-h-11 items-center gap-1.5 border px-3.5 py-2 text-xs font-bold tracking-wider uppercase transition"
					>
						<IconRotateCcw class="h-3.5 w-3.5" />
						Reset
					</button>
				{/if}
			</div>
		</div>

		<div
			class="border-surface-800 mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs"
			aria-live="polite"
		>
			<p class="text-tertiary-500 m-0 font-black tracking-wider uppercase italic tabular-nums">
				Showing {filteredLaws.length} of {counts.all}
				{counts.all === 1 ? 'jurisdiction' : 'jurisdictions'}
			</p>
			<p class="text-surface-300 m-0 flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">
				<span>Last reviewed {THREE_FEET_LAWS_LAST_REVIEWED} · Official trackers:</span>
				{#each THREE_FEET_LAWS_NATIONAL_SOURCES.slice(0, 2) as refSource, refIdx (refSource.url)}
					<a
						href={refSource.url}
						target="_blank"
						rel="noopener noreferrer"
						class="text-primary-400 hover:text-primary-300 inline-flex items-center gap-1 underline pointer-coarse:min-h-11"
					>
						<span>{refSource.label}</span>
						<IconExternalLink class="h-3 w-3 shrink-0" />
					</a>{refIdx < 1 ? '·' : ''}
				{/each}
			</p>
		</div>
	</div>

	<!-- JURISDICTION LEDGER -->
	<section
		class="bg-surface-950 px-6 py-8 sm:px-10 lg:px-12 lg:py-10"
		aria-labelledby="safe-passing-ledger-heading"
	>
		<h2 id="safe-passing-ledger-heading" class="sr-only">
			Jurisdiction-by-jurisdiction passing rules
		</h2>

		{#if filteredLaws.length}
			<div class="border-surface-800 border-t-2">
				{#each filteredLaws as law, index (law.state)}
					<details
						class={`group border-surface-800 border-b-2 border-l-4 ${
							law.status === 'no-specific-law' ? 'border-l-warning-500' : 'border-l-secondary-500'
						}`}
						open={shouldOpenEntry(index)}
					>
						<summary
							class="hover:bg-surface-900 grid min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-3.5 transition sm:px-5 lg:grid-cols-[minmax(12rem,1.2fr)_minmax(11rem,1.1fr)_minmax(12rem,1.3fr)_auto_auto]"
						>
							<span
								class="text-surface-50 text-base font-black tracking-tight uppercase sm:text-lg"
							>
								{law.state}
							</span>
							<span class="text-primary-500 text-sm font-black tracking-wide uppercase">
								{law.distance}
							</span>
							<span class="text-surface-300 font-mono text-xs sm:text-sm">
								{law.statute}
							</span>
							<span
								class={`justify-self-start border px-2.5 py-1 text-[11px] font-bold tracking-wider uppercase ${
									law.status === 'no-specific-law'
										? 'border-warning-500 text-warning-400 bg-surface-900'
										: 'border-secondary-500 text-secondary-300 bg-surface-900'
								}`}
							>
								{getSafePassingLawStatusLabel(law.status)}
							</span>
							<span
								class="text-primary-500 justify-self-end text-sm font-black transition-transform group-open:rotate-180"
								aria-hidden="true"
							>
								⌄
							</span>
						</summary>

						<div class="bg-surface-900 border-surface-800 border-t px-4 py-5 sm:px-6">
							<p class="text-surface-100 m-0 max-w-4xl text-base leading-relaxed">
								{law.summary}
							</p>

							<dl
								class="border-surface-800 mt-4 grid gap-4 border-t pt-4 sm:grid-cols-2 lg:grid-cols-4"
							>
								<div>
									<dt class="text-surface-300 text-[11px] font-bold tracking-[0.16em] uppercase">
										Statute or search term
									</dt>
									<dd class="text-surface-50 m-0 mt-1 font-mono text-sm font-bold">
										{law.statute}
									</dd>
								</div>
								<div>
									<dt class="text-surface-300 text-[11px] font-bold tracking-[0.16em] uppercase">
										Rule classification
									</dt>
									<dd class="text-surface-50 m-0 mt-1 text-sm font-bold">
										{getSafePassingLawStatusLabel(law.status)}
									</dd>
								</div>
								{#if law.passed}
									<div>
										<dt class="text-surface-300 text-[11px] font-bold tracking-[0.16em] uppercase">
											Listed as passed
										</dt>
										<dd class="text-surface-50 m-0 mt-1 text-sm font-bold tabular-nums">
											{law.passed}
										</dd>
									</div>
								{/if}
								{#if law.ranking}
									<div>
										<dt class="text-surface-300 text-[11px] font-bold tracking-[0.16em] uppercase">
											Workbook ranking
										</dt>
										<dd class="text-surface-50 m-0 mt-1 text-sm font-bold tabular-nums">
											#{law.ranking}
										</dd>
									</div>
								{/if}
							</dl>

							<div class="mt-5 flex flex-wrap gap-2.5">
								{#each getSafePassingLawSources(law) as source, sourceIdx (source.url)}
									<a
										href={source.url}
										target="_blank"
										rel="noopener noreferrer"
										class={sourceIdx === 0
											? 'bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center gap-2 px-4 py-2.5 text-xs font-black tracking-wider uppercase transition hover:no-underline'
											: 'border-surface-500 bg-surface-950 text-surface-100 hover:border-primary-500 hover:text-primary-400 inline-flex min-h-11 items-center gap-2 border px-4 py-2.5 text-xs font-black tracking-wider uppercase transition hover:no-underline'}
									>
										<span>{source.label}</span>
										<IconExternalLink class="h-4 w-4 shrink-0" />
									</a>
								{/each}
							</div>
						</div>
					</details>
				{/each}
			</div>
		{:else}
			<div
				class="border-surface-800 bg-surface-900 flex flex-col items-start gap-4 border-2 p-6 sm:p-8"
			>
				<p class="text-surface-50 m-0 text-lg font-black uppercase">
					No jurisdictions match “{query}”
				</p>
				<p class="text-surface-300 m-0 text-sm leading-relaxed">
					Try searching by a full state name (for example, Pennsylvania or Arizona), a passing
					buffer such as 3 feet or 4 feet, or reset active filters to browse all {counts.all}
					jurisdictions.
				</p>
				<button
					type="button"
					onclick={resetFilters}
					class="bg-primary-500 text-surface-950 hover:bg-primary-400 inline-flex min-h-11 items-center gap-2 px-5 py-2.5 text-xs font-black tracking-wider uppercase transition"
				>
					Show all {counts.all} jurisdictions
				</button>
			</div>
		{/if}

		<!-- 2022 EDUCATIONAL DISCLAIMER -->
		<LandmarkAside
			class="border-tertiary-500 bg-surface-900 mt-8 border-l-4 px-5 py-4"
			ariaLabel="Legal and currency disclaimer"
		>
			<p class="text-surface-200 m-0 text-sm leading-relaxed">
				<strong class="text-surface-50 font-black uppercase">
					Last Reviewed {THREE_FEET_LAWS_LAST_REVIEWED} · Educational Reference:
				</strong>
				As of our {THREE_FEET_LAWS_LAST_REVIEWED} legislative review ({THREE_FEET_LAWS_SOURCE_FILE}),
				{counts.rule} jurisdictions define a specific passing rule and {counts.noSpecificLaw} rely on
				general safe-passing standards. Traffic laws change and may be interpreted differently by state
				or municipality. Confirm current statutory language with each jurisdiction’s linked official statute
				or driver handbook, the
				<a
					href={THREE_FEET_LAWS_NATIONAL_SOURCES[0].url}
					target="_blank"
					rel="noopener noreferrer"
					class="text-primary-400 hover:text-primary-300 font-semibold underline"
					>{THREE_FEET_LAWS_NATIONAL_SOURCES[0].label}</a
				>, and
				<a
					href={THREE_FEET_LAWS_NATIONAL_SOURCES[1].url}
					target="_blank"
					rel="noopener noreferrer"
					class="text-primary-400 hover:text-primary-300 font-semibold underline"
					>{THREE_FEET_LAWS_NATIONAL_SOURCES[1].label}</a
				>; this directory provides educational information, not legal advice.
			</p>
		</LandmarkAside>
	</section>
{/if}

<style>
	summary::-webkit-details-marker {
		display: none;
	}

	:global(.site-advocacy) .laws-directory-controls {
		display: grid;
		gap: 1rem;
		padding: 1rem clamp(1.25rem, 4vw, 2.5rem);
		border-bottom: 1px solid var(--advocacy-line);
		background: #f5f8f6;
	}

	:global(.site-advocacy) .laws-directory-search {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
		min-height: 2.75rem;
		padding: 0 0.35rem 0 0.85rem;
		border: 1px solid var(--advocacy-line);
		border-radius: 0.65rem;
		background: #fbfcf9;
		color: var(--advocacy-blue);
	}

	:global(.site-advocacy) .laws-directory-search:focus-within {
		border-color: var(--advocacy-blue);
		box-shadow: 0 0 0 2px rgb(29 83 107 / 0.2);
	}

	:global(.site-advocacy) .laws-directory-search input {
		flex: 1;
		min-width: 0;
		width: 100%;
		min-height: 2.75rem;
		padding: 0.68rem 0.4rem 0.68rem 0;
		border: 0;
		outline: 0;
		box-shadow: none;
		background: transparent;
		color: var(--advocacy-ink);
		font-size: 1rem;
	}

	:global(.site-advocacy) .laws-directory-search input:focus {
		outline: 0;
		box-shadow: none;
	}

	:global(.site-advocacy) .laws-directory-search input::-webkit-search-cancel-button {
		-webkit-appearance: none;
		appearance: none;
		display: none;
	}

	:global(.site-advocacy) .laws-directory-search input::placeholder {
		color: #788b98;
	}

	:global(.site-advocacy) .laws-directory-search button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		width: 2.75rem;
		height: 2.75rem;
		min-width: 2.75rem;
		min-height: 2.75rem;
		border-radius: 999px;
		color: var(--advocacy-muted);
		font-size: 1.4rem;
		line-height: 1;
	}

	:global(.site-advocacy) .laws-directory-search button:hover {
		background: #e5ebc1;
		color: var(--advocacy-ink);
	}

	:global(.site-advocacy) .laws-directory-filters {
		display: flex;
		flex-wrap: wrap;
		gap: 0.45rem;
	}

	:global(.site-advocacy) .laws-directory-filters button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		gap: 0.45rem;
		min-width: 2.75rem;
		min-height: 2.75rem;
		padding: 0.48rem 0.8rem;
		border: 1px solid transparent;
		border-radius: 999px;
		color: var(--advocacy-muted);
		font-size: 0.78rem;
		font-weight: 700;
		transition:
			background 150ms ease,
			color 150ms ease,
			border-color 150ms ease;
	}

	:global(.site-advocacy) .laws-directory-filters button span {
		display: grid;
		place-items: center;
		min-width: 1.35rem;
		height: 1.35rem;
		padding: 0 0.25rem;
		border-radius: 999px;
		background: #e5ece8;
		font-size: 0.68rem;
	}

	:global(.site-advocacy) .laws-directory-filters button:hover,
	:global(.site-advocacy) .laws-directory-filters button.active {
		border-color: var(--advocacy-blue);
		background: var(--advocacy-blue);
		color: #ffffff;
	}

	:global(.site-advocacy) .laws-directory-filters button.active span {
		background: rgb(255 255 255 / 0.18);
	}

	:global(.site-advocacy) .laws-directory-summary {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 0.5rem 1rem;
		padding: 0.85rem clamp(1.25rem, 4vw, 2.5rem);
		color: var(--advocacy-muted);
		font-size: 0.76rem;
		font-weight: 650;
	}

	:global(.site-advocacy) .laws-directory-summary-sources a,
	:global(.site-advocacy) .laws-directory-disclaimer a {
		color: var(--advocacy-blue);
		font-weight: 700;
		text-decoration: underline;
		overflow-wrap: anywhere;
	}

	:global(.site-advocacy) .laws-directory-list {
		padding: 0 clamp(1.25rem, 4vw, 2.5rem);
	}

	:global(.site-advocacy) .law-entry {
		border-top: 1px solid var(--advocacy-line);
	}

	:global(.site-advocacy) .law-entry-summary {
		display: grid;
		grid-template-columns: minmax(10rem, 1.1fr) minmax(12rem, 1.4fr) minmax(10rem, auto) auto;
		align-items: center;
		gap: 1rem;
		padding: 1rem 0;
		cursor: pointer;
		list-style: none;
	}

	:global(.site-advocacy) .law-entry-state {
		color: var(--advocacy-ink);
		font-size: 1rem;
		font-weight: 800;
	}

	:global(.site-advocacy) .law-entry-distance {
		color: var(--advocacy-blue);
		font-size: 0.85rem;
		font-weight: 700;
	}

	:global(.site-advocacy) .law-entry-status {
		justify-self: start;
		padding: 0.32rem 0.55rem;
		border-radius: 999px;
		background: #e5ebc1;
		color: var(--advocacy-ink);
		font-size: 0.68rem;
		font-weight: 750;
		white-space: nowrap;
	}

	:global(.site-advocacy) .law-entry-chevron {
		color: var(--advocacy-blue);
		font-size: 1.25rem;
		transition: transform 150ms ease;
	}

	:global(.site-advocacy) .law-entry[open] .law-entry-chevron {
		transform: rotate(180deg);
	}

	:global(.site-advocacy) .law-entry-detail {
		display: grid;
		gap: 1rem;
		padding: 0 0 1.25rem;
	}

	:global(.site-advocacy) .law-entry-summary-copy {
		max-width: 58rem;
		color: var(--advocacy-muted);
		font-size: 0.94rem;
		line-height: 1.65;
	}

	:global(.site-advocacy) .law-entry-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 1rem 2rem;
		padding: 0.9rem;
		border-radius: 0.65rem;
		background: #eef3f0;
	}

	:global(.site-advocacy) .law-entry-meta span,
	:global(.site-advocacy) .law-entry-meta strong {
		display: block;
	}

	:global(.site-advocacy) .law-entry-meta span {
		margin-bottom: 0.25rem;
		color: var(--advocacy-muted);
		font-size: 0.68rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
	}

	:global(.site-advocacy) .law-entry-meta strong {
		color: var(--advocacy-ink);
		font-size: 0.82rem;
	}

	:global(.site-advocacy) .law-entry-sources {
		display: flex;
		flex-wrap: wrap;
		gap: 0.6rem;
	}

	:global(.site-advocacy) .law-entry-source {
		display: inline-flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.6rem;
		width: fit-content;
		max-width: 100%;
		min-height: 2.75rem;
		padding: 0.6rem 0.75rem;
		border-radius: 0.55rem;
		background: var(--advocacy-ink);
		color: #ffffff;
		font-size: 0.78rem;
		font-weight: 750;
		text-decoration: none;
	}

	:global(.site-advocacy) .law-entry-source:hover {
		background: var(--advocacy-blue);
	}

	:global(.site-advocacy) .laws-directory-empty {
		display: grid;
		place-items: center;
		gap: 0.6rem;
		padding: 3rem 1rem;
		color: var(--advocacy-muted);
		text-align: center;
	}

	:global(.site-advocacy) .laws-directory-disclaimer {
		margin: 0 clamp(1.25rem, 4vw, 2.5rem) 1.35rem;
		padding-top: 1rem;
		border-top: 1px solid var(--advocacy-line);
		color: var(--advocacy-muted);
		font-size: 0.73rem;
		line-height: 1.55;
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .laws-directory-search {
		background: #102e3e;
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .law-entry-state,
	:global([data-color-mode='dark']) :global(.site-advocacy) .law-entry-meta strong {
		color: #f4f7f5;
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .law-entry-distance {
		color: var(--advocacy-lime);
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .law-entry-summary-copy,
	:global([data-color-mode='dark']) :global(.site-advocacy) .law-entry-meta span {
		color: var(--advocacy-muted);
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .laws-directory-controls,
	:global([data-color-mode='dark']) :global(.site-advocacy) .law-entry-meta {
		background: #081c28;
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .laws-directory-summary,
	:global([data-color-mode='dark']) :global(.site-advocacy) .laws-directory-disclaimer {
		color: var(--advocacy-muted);
	}

	:global([data-color-mode='dark']) :global(.site-advocacy) .laws-directory-summary-sources a,
	:global([data-color-mode='dark']) :global(.site-advocacy) .laws-directory-disclaimer a {
		color: var(--advocacy-lime);
	}

	@media (max-width: 700px) {
		:global(.site-advocacy) .law-entry-summary {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 0.45rem 0.75rem;
		}

		:global(.site-advocacy) .law-entry-distance {
			grid-column: 1;
			grid-row: 2;
		}

		:global(.site-advocacy) .law-entry-status {
			grid-column: 1;
			grid-row: 3;
			justify-self: start;
		}

		:global(.site-advocacy) .law-entry-chevron {
			grid-column: 2;
			grid-row: 1 / span 3;
			align-self: center;
		}

		:global(.site-advocacy) .laws-directory-summary {
			flex-direction: column;
			gap: 0.25rem;
		}
	}
</style>
