<script>
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import Clock from '@lucide/svelte/icons/clock-3';
	import ArrowRight from '@lucide/svelte/icons/arrow-right';
	import List from '@lucide/svelte/icons/list';
	import CityContacts from './CityContacts.svelte';
	const sections = [
		['compare', 'Spot the change'],
		['contacts', 'Where to report'],
		['city', 'Find city contacts'],
		['report', 'Write a report'],
		['clubs', 'When only the club map is wrong']
	];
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

<article class="bg-surface-950 text-surface-50 min-w-0 wrap-anywhere">
	<header
		class="bg-primary-500 text-surface-950 grid grid-cols-[minmax(0,1fr)_2.5rem] sm:grid-cols-[minmax(0,1fr)_3rem]"
	>
		<div class="flex min-w-0 flex-col gap-6 px-6 pt-8 pb-9 sm:px-10 lg:px-14 lg:pt-10 lg:pb-11">
			<a
				href="/learn"
				class="bg-surface-950 text-primary-500 hover:bg-secondary-500 hover:text-surface-50 inline-flex min-h-11 items-center self-start px-3 py-2 text-xs font-black tracking-[0.18em] uppercase"
				>← Learn library</a
			>
			<div class="flex flex-col gap-5">
				<h1
					class="text-surface-950! m-0 min-w-0 text-[clamp(2.2rem,5.5vw,5.25rem)] leading-[0.88] font-black tracking-[-0.04em] text-balance wrap-anywhere uppercase italic"
				>
					How to spot and report bike map errors
				</h1>
				<p class="m-0 max-w-3xl text-lg leading-snug font-medium text-balance sm:text-2xl">
					The map shows a bike lane all the way to the park. Halfway there, the lane ends. Here’s
					how to flag the gap for the next rider.
				</p>
			</div>
			<div
				class="border-surface-950 flex flex-wrap items-center gap-x-6 gap-y-3 border-t-[3px] pt-5 text-xs font-black tracking-[0.16em] uppercase"
			>
				<span class="flex items-center gap-2"><Clock class="size-4" />4 min read</span>
				<span class="bg-surface-950 text-primary-500 px-2.5 py-1">Education</span>
				<a href="#report" class="inline-flex min-h-11 items-center gap-2 hover:underline sm:ml-auto"
					>Report template <ArrowRight class="size-4" /></a
				>
			</div>
		</div>
		<div
			class="bg-tertiary-500 text-surface-950 border-surface-950 flex flex-col items-center justify-between border-l-[3px] py-4"
			aria-hidden="true"
		>
			<span class="text-sm leading-none font-black italic sm:text-lg">3FT</span>
			<span
				class="my-3 flex-1 self-stretch bg-[repeating-linear-gradient(180deg,currentColor_0_3px,transparent_3px_18px)] [mask-image:linear-gradient(90deg,#000_0_45%,transparent_45%)]"
			></span>
			<span class="text-sm leading-none font-black italic sm:text-lg">0</span>
		</div>
	</header>
	<div class="px-5 py-9 sm:px-10 lg:px-14 lg:py-14">
		<div
			class="mx-auto grid max-w-4xl grid-cols-1 gap-8 xl:max-w-[82rem] xl:grid-cols-[minmax(0,1fr)_260px] xl:gap-10"
		>
			<nav
				aria-label="On this page"
				class="border-surface-800 border-2 p-4 xl:sticky xl:top-32 xl:col-start-2 xl:row-start-1 xl:self-start"
			>
				<div
					class="text-primary-500 border-surface-800 flex items-center gap-2 border-b-2 pb-3 text-xs font-black tracking-[0.2em] uppercase"
				>
					<List class="size-4" />On this page
				</div>
				<div class="grid sm:grid-cols-2 xl:grid-cols-1">
					{#each sections as [id, label], i (id)}
						<a
							href={'#' + id}
							class="hover:bg-primary-500 hover:text-surface-950 flex min-h-11 items-center gap-3 px-2 text-sm font-bold"
							><span class="font-black italic">0{i + 1}</span>{label}</a
						>
					{/each}
				</div>
			</nav>
			<div class="prose prose-invert max-w-none min-w-0 xl:col-start-1 xl:row-start-1">
				<h2 id="compare">Spot the change</h2>
				<p>
					First check the map key. A line can mark a suggested route even where riders share a lane
					with drivers. A street can also have a bike lane on just one side. Check the direction you
					rode before reporting a gap.
				</p>
				<p>
					<strong>Try the three examples below.</strong> Follow the arrows from Oak to Elm. The top row
					shows what the map promises. The bottom row shows what a rider sees. Look just past Pine to
					spot the difference.
				</p>
				<figure
					class="not-prose bg-surface-900 border-surface-800 text-surface-50 my-6 border-2 p-3 sm:p-6"
				>
					<div role="group" aria-label="Map error examples" class="grid gap-2 sm:grid-cols-3">
						{#each cases as item, i (item.label)}
							<button type="button" aria-pressed={selected === i} onclick={() => (selected = i)}
								>{item.label}</button
							>
						{/each}
					</div>
					<svg viewBox="0 0 360 192" aria-hidden="true" class="mx-auto my-4 w-full max-w-xl">
						{#each ['Oak', 'Pine', 'Elm'] as name, i (name)}
							<path
								d={`M${40 + i * 140} 28v155`}
								stroke="var(--color-surface-700)"
								stroke-width="19"
							/>
							<text x={40 + i * 140} y="20" text-anchor="middle">{name}</text>
						{/each}
						{#each [example.map, example.street] as mode, i (i)}
							<g transform={'translate(0 ' + (i * 76 + 30) + ')'}>
								<rect y="25" width="360" height="44" fill="var(--color-surface-700)" />
								<path d="M0 37H360" stroke="white" stroke-dasharray="13 9" />
								<text x="56" y="17">{i ? 'Street' : 'Map'} →</text>
								<path
									d={mode === 1 ? 'M40 55H180' : 'M40 55H320'}
									stroke="var(--color-primary-500)"
									stroke-width="12"
								/>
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
					<small
						>Lane in yellow {selected === 1
							? '· White blocks mark a barrier'
							: selected === 2
								? '· X marks the closure'
								: ''}</small
					>
					<figcaption aria-live="polite" class="border-surface-700 mt-4 border-t-2 pt-4">
						<strong>{example.finding}</strong>
						{example.action}
					</figcaption>
				</figure>
				<p>
					<strong>Before you report, get clear of traffic.</strong> Wait until you’re stopped
					somewhere safe to use your phone. If the route looks uncertain, choose another way and
					check local closures before your next ride. See
					<a href="https://www.nhtsa.gov/road-safety/bicycle-safety"
						>NHTSA’s route planning advice</a
					>.
				</p>

				<h2 id="contacts">Where to report</h2>
				<p>
					<strong>What needs to change?</strong> If the lane is missing from the map, start with the app
					that showed it. If the map looks right but the directions send you the wrong way, report the
					turn. If you need someone to clear glass or repair pavement, contact the crew responsible for
					the street.
				</p>
				<!-- svelte-ignore a11y_no_redundant_roles -->
				<table role="table" class="w-full table-fixed">
					<thead role="rowgroup"
						><tr role="row"
							><th scope="col" role="columnheader">What’s wrong?</th><th
								scope="col"
								role="columnheader">Where to report it</th
							></tr
						></thead
					>
					<tbody role="rowgroup">
						<tr role="row"
							><th scope="row" role="rowheader">Google Maps shows the wrong road</th><td role="cell"
								>On a computer, select the affected stretch in <a href="https://www.google.com/maps"
									>Google Maps</a
								>. For a missing road, closure or incorrect one-way restriction, follow
								<a href="https://support.google.com/maps/answer/10271004?hl=en"
									>Google’s road correction steps</a
								>.</td
							></tr
						>
						<tr role="row"
							><th scope="row" role="rowheader">Google Maps suggests a bad turn</th><td role="cell"
								>Recreate the cycling route on a computer. Open the route details, choose <strong
									>Send Product Feedback</strong
								>
								and flag the wrong step.
								<a href="https://support.google.com/maps/answer/6194894?hl=en"
									>Reporting directions</a
								> is available in some regions.</td
							></tr
						>
						<tr role="row"
							><th scope="row" role="rowheader">Apple Maps is missing a path</th><td role="cell"
								>On iPhone, press and hold where the path begins. Scroll to the bottom of the pin’s
								card and tap <strong>Report Something Missing</strong>. See
								<a
									href="https://support.apple.com/guide/iphone/report-an-issue-with-maps-iph2c075a8e8/ios"
									>Apple’s Maps reporting guide</a
								> for other issues.</td
							></tr
						>
						<tr role="row"
							><th scope="row" role="rowheader">OpenStreetMap shows the wrong lane type</th><td
								role="cell"
								><a href="https://www.openstreetmap.org/note/new"
									>Add a public note on OpenStreetMap</a
								>. Zoom in and move the marker to the exact change. Tell local mappers where the
								barrier ends and paint begins. Leave out personal details.</td
							></tr
						>
						<tr role="row"
							><th scope="row" role="rowheader">Ride with GPS shows the wrong surface</th><td
								role="cell"
								>Check <a
									href="https://support.ridewithgps.com/hc/en-us/articles/4419010818203-OSM-Map-Data"
									>how Ride with GPS uses OpenStreetMap</a
								>. If the same error appears there,
								<a href="https://www.openstreetmap.org/note/new">leave a map note</a> naming the stretch
								and its actual surface.</td
							></tr
						>
						<tr role="row"
							><th scope="row" role="rowheader">A club route has a bad turn</th><td role="cell"
								>Send the ride leader the route link and turn number. A saved route can still
								contain an old instruction after the map changes. Ask the leader to check the turn
								list and share a corrected route. <a href="#clubs"
									>Check for a gap on the club map</a
								>.</td
							></tr
						>
						<tr role="row"
							><th scope="row" role="rowheader">Glass, potholes or a blocked lane</th><td
								role="cell"
								>For nonemergency street repairs, <a href="#city"
									>find the city’s reporting options</a
								>. For a trail, check the managing park’s website. Include the nearest address and
								which side of the street needs attention.</td
							></tr
						>
					</tbody>
				</table>
				<p>
					<strong>Sometimes two reports help.</strong> If construction blocks a lane on tomorrow’s club
					ride, tell the organizer now so riders can get a detour. Then report the temporary closure in
					the app with any posted dates.
				</p>
				<h2 id="city">Find city contacts</h2>
				<p>
					Choose the city where you saw the problem. For a pothole or debris in a bike lane, give
					the nearest address, the direction you were riding and what needs clearing or repair. Save
					the request number so you can follow up.
				</p>
				<CityContacts />
				<h2 id="report">Write a report</h2>
				<p>
					Give someone who has never ridden this street enough detail to find the problem. For a map
					correction, copy the template below and paste it into the app’s feedback form or a message
					to the ride leader. Copying it here sends nothing.
				</p>
				<ul>
					<li>
						<strong>Where?</strong> Drop a pin and name both cross streets and your direction.
					</li>
					<li>
						<strong>When?</strong> Include the date you saw it. Flag anything temporary or uncertain.
					</li>
					<li>
						<strong>What changed?</strong> Describe the markings or barriers and say what the map shows
						instead.
					</li>
				</ul>
				<blockquote>
					“On May 6, riding east on Lake Road in Fairview, I saw a painted bike lane from Pine to
					Elm. Your map ends the lane at Pine. Please extend it east to Elm.”
				</blockquote>
				<div class="not-prose border-primary-500 bg-surface-900 my-6 border-l-4 p-5 sm:p-7">
					<strong class="text-primary-500 text-xs font-black tracking-[0.18em] uppercase"
						>Report template</strong
					>
					<p class="my-4">{template}</p>
					<CopyStatusButton
						value={template}
						label="Copy report template"
						class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-black uppercase"
					/>
				</div>
				<p>
					Replace the brackets before sending. Save the report link so you can check the same block
					later and follow up if the error remains.
				</p>

				<h2 id="clubs">When only the club map is wrong</h2>
				<p>
					Imagine your club’s route shows a gap in a bike lane you rode yesterday. Before asking the
					city to change its map, open the original bike map and the club’s version at the same
					intersection. Check the legend and travel direction on both.
				</p>
				<ul>
					<li>
						<strong>Only the club map has a gap?</strong> Send the route organizer both links and name
						the cross streets. Ask them to check the saved route or the file they imported.
					</li>
					<li>
						<strong>Both maps show the same mistake?</strong> Report it to the
						<a href="#contacts">map publisher</a> and alert the ride leader so they can update the route
						before the next ride.
					</li>
				</ul>
				<details class="border-surface-800 my-6 border-2 px-4">
					<summary class="text-primary-500 cursor-pointer py-4 font-bold"
						>How a club map can lose a lane · Philadelphia example</summary
					>
					<p>
						Zuch Huang of Spreadsheet to App spotted a way that copying <a
							href="https://opendataphilly.org/datasets/bike-network/"
							>Philadelphia’s Bike Network</a
						> could create a gap. On 13th Street, the city records four adjoining pieces under two street
						segment numbers. A tool that keeps just one piece per number can erase the places where the
						lane changes.
					</p>
					<p>
						Try that shortcut below. The blocks show the pieces in order, with each piece’s own ID
						underneath.
					</p>
					<figure
						class="not-prose bg-surface-900 border-surface-800 text-surface-50 my-6 border-2 p-3 sm:p-6"
					>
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
						<button type="button" aria-pressed={reduced} onclick={() => (reduced = !reduced)}
							>{reduced ? 'Restore all four features' : 'Keep one row per segment'}</button
						>
						<figcaption class="mt-3" aria-live="polite">
							{reduced
								? '2 of 4 remain. Both painted pieces survive, but the shared and separated sections disappear.'
								: '4 of 4 pieces shown. Each has its own object ID.'}
						</figcaption>
					</figure>
					<p>
						<strong>For volunteers building maps,</strong> keep every piece in the file and use the street
						segment number only to group them. Compare the finished map with the original before sharing
						it. This simulation illustrates a possible copying error, not a change on the street or a
						documented mistake by a club.
					</p>
				</details>
				<footer class="border-primary-500 mt-8 border-t-4 pt-4">
					<strong>Remember the block.</strong> Identify where the difference starts and ends, describe
					what you saw and send it to the person who can fix it. That gives the next rider a better picture
					of what lies ahead.
				</footer>
			</div>
		</div>
	</div>
</article>

<style>
	.prose {
		font-size: clamp(1rem, 1.2vw, 1.125rem);
		line-height: 1.85;
	}
	.prose > :is(p, ul, blockquote) {
		max-width: 72ch;
	}
	.prose a {
		color: var(--color-primary-500);
		text-underline-offset: 3px;
		text-decoration: underline;
	}
	.prose :global(:is(h1, h2, h3, h4, h5, h6)) {
		color: var(--color-primary-50);
	}
	h2 {
		scroll-margin-top: 9rem;
		text-align: left;
		font-size: clamp(1.5rem, 2.2vw, 2rem);
		line-height: 1.1;
		margin-bottom: 0.65em;
	}
	h2:not(:first-child) {
		margin-top: 2.5em;
		border-top: 2px solid var(--color-surface-800);
		padding-top: 1em;
	}
	h2:first-child {
		margin-top: 0;
	}
	table {
		border: 2px solid var(--color-surface-800);
	}
	thead {
		background: var(--color-surface-900);
	}
	thead th {
		color: var(--color-primary-500);
		text-transform: uppercase;
		letter-spacing: 0.1em;
		font-size: 0.8rem;
	}
	.prose :is(th, td) {
		padding: 0.8rem;
		vertical-align: top;
		text-align: left;
	}
	th:first-child {
		width: 33%;
	}
	@media (max-width: 36rem) {
		table,
		tbody,
		tr,
		th,
		td {
			display: block;
			width: 100%;
		}
		thead {
			position: absolute;
			clip-path: inset(50%);
			width: 1px;
			height: 1px;
			overflow: hidden;
		}
		th:first-child {
			width: 100%;
			background: var(--color-surface-900);
			color: var(--color-primary-500);
		}
	}
	figure {
		line-height: 1.55;
	}
	figure button {
		min-height: 44px;
		border: 2px solid var(--color-surface-600);
		padding: 0.65rem 0.85rem;
		font-size: 0.875rem;
		font-weight: 800;
		cursor: pointer;
	}
	figure button:hover {
		border-color: var(--color-primary-500);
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
		background: var(--color-primary-500);
		color: var(--color-surface-950);
	}
	.lost {
		border: 1px dashed;
	}
</style>
