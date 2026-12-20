<script>
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	const cases = [
		{
			label: 'Missing lane',
			map: 1,
			street: 2,
			finding: 'The map stops at Pine. The painted lane continues to Elm.',
			action: 'Ask the map publisher to extend the line one block.'
		},
		{
			label: 'Wrong lane type',
			map: 3,
			street: 2,
			finding:
				'The map shows a barrier past Pine. On the street, only paint separates riders from traffic.',
			action:
				'Ask the publisher to change the lane type between Pine and Elm. Leave the first block alone.'
		},
		{
			label: 'Temporary closure',
			map: 2,
			street: 0,
			finding: 'The lane continues past Pine, but construction blocks the next block.',
			action:
				'Check the road agency’s detour notice. Report a temporary closure with any posted dates and keep the permanent lane on the map.'
		}
	];
	let selected = $state(0);
	const example = $derived(cases[selected]);
	const template =
		'On [date], traveling [direction] on [street] from [cross street] to [cross street] in [city], I saw [markings, signs or barrier]. [Map name and link] shows [difference]. Please [specific correction].';
	let reduced = $state(false);
	const pieces = ['Shared', 'Painted', 'Painted', 'Separated'];
</script>

<svelte:head
	><title>How to spot and report bike map errors · 3 Feet Please</title>
	<meta
		name="description"
		content="Compare a bike map with the street, identify who can fix a missing lane or closure, and copy a short report."
	/></svelte:head
>

<article
	class="mx-auto w-full max-w-4xl min-w-0 px-4 py-10 text-lg leading-relaxed wrap-anywhere sm:px-10"
>
	<a href="/learn">← Learn library</a>
	<header class="bg-primary-500 text-surface-950 my-6 p-6 sm:p-10">
		<strong class="text-xs tracking-widest uppercase">Education / Field guide</strong>
		<h1
			class="text-surface-950! my-4 text-4xl leading-none font-black tracking-tight uppercase italic sm:text-6xl"
		>
			How to spot and report bike map errors
		</h1>
		<p>
			A green line runs all the way to the park. Halfway there, the bike lane ends. To help the next
			rider, pinpoint where the street and the map part ways.
		</p>
	</header>
	<h2>01 / Spot the change</h2>
	<p>
		First check the map key. A line can mark a suggested route even where riders share a lane with
		drivers. If the key promises a bike lane, compare one direction at a time.
	</p>
	<figure class="bg-surface-900 text-surface-50 my-5 p-4 sm:p-6">
		<div class="flex flex-wrap gap-2">
			{#each cases as item, i (item.label)}
				<button aria-pressed={selected === i} onclick={() => (selected = i)}>{item.label}</button>
			{/each}
		</div>
		<svg viewBox="0 0 360 192" aria-hidden="true" class="w-full">
			{#each ['Oak', 'Pine', 'Elm'] as name, i (name)}
				<path d={`M${40 + i * 140} 28v155`} stroke="#475569" stroke-width="19" />
				<text x={40 + i * 140} y="20" text-anchor="middle">{name}</text>
			{/each}
			{#each [example.map, example.street] as mode, i (i)}
				<g transform={'translate(0 ' + (i * 76 + 30) + ')'}>
					<rect y="25" width="360" height="44" fill="#475569" />
					<path d="M0 37H360" stroke="white" stroke-dasharray="13 9" />
					<text x="56" y="17">{i ? 'Street' : 'Map'} →</text>
					<path d={mode === 1 ? 'M40 55H180' : 'M40 55H320'} stroke="#5eead4" stroke-width="12" />
					{#if selected === 1}<path
							d={mode === 3 ? 'M40 46H320' : 'M40 46H180'}
							stroke="white"
							stroke-width="5"
							stroke-dasharray="9 3"
						/>{/if}
					{#if mode === 0}<path
							d="M190 44l22 22m0-22l-22 22"
							stroke="#ffae42"
							stroke-width="7"
						/>{/if}
				</g>
			{/each}
		</svg>
		<small>Teal line = bike lane · White blocks = barrier · X = closure</small>
		<figcaption aria-live="polite" class="mt-4">
			<strong>{example.finding}</strong>
			{example.action}
		</figcaption>
	</figure>
	<p>
		<strong>Before you report, get clear of traffic.</strong> Wait until you’re stopped somewhere
		safe to use your phone. If the route looks uncertain, choose another way and check local
		closures before your next ride. See
		<a href="https://www.nhtsa.gov/road-safety/bicycle-safety">NHTSA’s route planning advice</a>.
	</p>

	<h2>02 / Who can fix it?</h2>
	<p>
		Send the report to whoever controls the problem. A map editor can redraw a line, but only the
		crew responsible for the street can clear broken glass.
	</p>
	<table class="w-full table-fixed">
		<thead><tr><th>What’s wrong?</th><th>Where to start</th></tr></thead>
		<tbody>
			<tr
				><th>Missing path or wrong lane type</th><td
					>Use the map publisher’s feedback tool. On <a
						href="https://www.openstreetmap.org/note/new">OpenStreetMap</a
					>, place a public note at the change and describe what you saw. Omit personal details.</td
				></tr
			>
			<tr
				><th>Wrong road or one-way restriction</th><td
					>On desktop <a href="https://support.google.com/maps/answer/10271004?hl=en">Google Maps</a
					>, open Menu → Edit the map → Add or fix a road where available. Select the affected
					stretch.</td
				></tr
			>
			<tr
				><th>Bad turn on a club ride</th><td
					>Send the organizer the route link and turn number. Ask them to check the cue sheet and
					update the shared route before the next ride.</td
				></tr
			>
			<tr
				><th>Debris, damage or blocked lane</th><td
					>Contact the road or trail manager. For nonemergency city repairs, try local public works
					or 311 where available.</td
				></tr
			>
		</tbody>
	</table>
	<p>
		<strong>Two problems can need two reports.</strong> If a long closure also affects directions, alert
		the map provider and the ride leader.
	</p>

	<h2>03 / Give the editor one clear fix</h2>
	<ul>
		<li><strong>Where?</strong> Drop a pin and name both cross streets and your direction.</li>
		<li>
			<strong>When?</strong> Include the date you saw it. Flag anything temporary or uncertain.
		</li>
		<li>
			<strong>What changed?</strong> Describe the markings or barriers and say what the map shows instead.
		</li>
	</ul>
	<blockquote>
		“On May 6, riding east on Lake Road in Fairview, I saw a painted bike lane from Pine to Elm.
		Your map ends the lane at Pine. Please extend it east to Elm.”
	</blockquote>
	<div class="my-5 border-2 p-5">
		<strong>Report template</strong>
		<p>{template}</p>
		<CopyStatusButton
			value={template}
			label="Copy report template"
			class="btn preset-filled-primary-500"
		/>
	</div>
	<p>
		Replace the brackets before sending. Save the report link so you can check the same block later
		and follow up if the error remains.
	</p>

	<h2>For clubs / Check your own map</h2>
	<p>
		A gap can appear when a club moves city data into a map. In <a
			href="https://opendataphilly.org/datasets/bike-network/">Philadelphia’s Bike Network</a
		>, four adjoining pieces of 13th Street share just two street IDs. Try keeping only the highest
		object ID for each street ID.
	</p>
	<figure class="bg-surface-900 text-surface-50 my-5 p-4">
		<strong>13th Street · South to north →</strong>
		<div class="my-4 grid grid-cols-4 gap-1 text-center text-xs sm:text-base">
			{#each ['440295', '440234'] as id (id)}<span class="col-span-2 border-b pb-1"
					>Segment {id}</span
				>{/each}
			{#each pieces as piece, i (i)}
				{@const lost = reduced && (i === 0 || i === 3)}
				<div class="py-3" class:lost class:kept={!lost}>
					{lost ? 'Gap' : piece}<br />{[2253, 5186, 5187, 2247][i]}
				</div>
			{/each}
		</div>
		<button aria-pressed={reduced} onclick={() => (reduced = !reduced)}
			>Keep one row per segment</button
		>
		<figcaption class="mt-3" aria-live="polite">
			{reduced
				? '2 of 4 remain. Both painted pieces survive, but the shared and separated sections disappear.'
				: '4 of 4 pieces shown. Each has its own object ID.'}
		</figcaption>
	</figure>
	<p>
		The gaps exist only in this simulation. We checked the adjoining endpoints in the city data
		using an example identified by Zuch Huang of Spreadsheet to App. The diagram shows sequence, not
		distance or current riding conditions.
	</p>
	<ul>
		<li>
			Keep each feature’s object ID within the export. Use the segment ID to group pieces and ask
			the publisher which key stays stable across releases.
		</li>
		<li>
			Compare counts before and after import. Trace a familiar route and check every change in lane
			type, even if the counts match.
		</li>
		<li>
			Log each discrepancy with a pin, date and person responsible. Check the corrected map before
			sharing it with riders.
		</li>
	</ul>
	<footer class="border-primary-500 mt-8 border-t-4 pt-4">
		<strong>Remember the block.</strong> Identify where the difference starts and ends, describe what
		you saw and send it to the person who can fix it. That gives the next rider a better picture of what
		lies ahead.
	</footer>
</article>

<style>
	h2 {
		font-size: clamp(1.5rem, 4vw, 2.2rem);
		font-weight: 900;
		line-height: 1.1;
		margin: 2rem 0 1rem;
		text-transform: uppercase;
	}
	p,
	ul,
	table {
		margin: 1rem 0;
	}
	a {
		text-decoration: underline;
		text-underline-offset: 0.18em;
		font-weight: 700;
	}
	ul {
		list-style: disc;
		padding-left: 1.4rem;
	}
	li {
		margin: 0.6rem 0;
	}
	th,
	td {
		padding: 0.75rem 0.4rem;
		text-align: left;
		vertical-align: top;
		border-bottom: 1px solid;
		font-size: clamp(0.92rem, 2vw, 1.05rem);
	}
	th {
		width: 32%;
	}
	blockquote {
		border-left: 6px solid var(--color-primary-500);
		padding-left: 1rem;
		font-style: italic;
	}
	figure button {
		border: 1px solid;
		padding: 0.65rem;
		font-size: 0.9rem;
		font-weight: 700;
		cursor: pointer;
	}
	figure button[aria-pressed='true'] {
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}
	text {
		fill: white;
		font: bold 14px sans-serif;
	}
	.kept {
		background: #5eead4;
		color: #0f172a;
	}
	.lost {
		border: 1px dashed;
	}
</style>
