<script>
	/**
	 * Reusable component for the "A.L.E.R.T." bicycle safety system.
	 */
	/** @type {{ showHeader?: boolean }} */
	let { showHeader = true } = $props();

	const ALERT_DATA = [
		{
			letter: 'A',
			label: 'AWARE',
			points: [
				'Watch for turning vehicles',
				'Ride outside of the door zone',
				'Stay alert for debris, potholes, and road hazards'
			]
		},
		{
			letter: 'L',
			label: 'LAWFUL',
			points: [
				'Obey traffic signals and stop signs',
				'Ride with traffic, not against it',
				'Use proper lane position'
			]
		},
		{
			letter: 'E',
			label: 'EYE-CATCHING',
			points: [
				'Wear bright visible clothing (e.g., 3FP jersey)',
				'Ride with reason, avoiding sidewalks',
				'Use bright lights: white front & red rear'
			]
		},
		{
			letter: 'R',
			label: 'RIDE READY',
			points: [
				'Perform an ABC Quick Check',
				'Plan your route',
				'Wear a helmet, gloves, & appropriate clothing'
			]
		},
		{
			letter: 'T',
			label: 'TELEGRAPH',
			points: [
				'Make your intentions clear to drivers',
				'Scan the road & use hand signals',
				'Leave enough space between parked cars'
			]
		}
	];
</script>

<div class="bg-surface-50-950 text-surface-950-50 flex flex-col gap-5 sm:gap-8">
	{#if showHeader}
		<div class="flex flex-col gap-2">
			<p
				class="text-secondary-700 dark:text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase"
			>
				Everyday Habits
			</p>
			<h2
				class="text-surface-950-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
			>
				Stay A.L.E.R.T.
			</h2>
			<p class="text-surface-700-300! m-0 text-sm font-bold tracking-wider uppercase">
				Tips for cyclist safety
			</p>
		</div>
	{/if}

	<div class="border-surface-950-50 @container flex min-w-0 flex-col border-t-2">
		{#each ALERT_DATA as section (section.letter)}
			<div
				class="border-surface-200-800 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 border-b py-4 @[42rem]:grid-cols-[4.5rem_minmax(0,14rem)_minmax(0,1fr)] @[42rem]:gap-6 @[42rem]:py-6"
			>
				<span
					class="bg-primary-500 text-surface-950 flex h-9 w-9 items-center justify-center text-3xl leading-none font-black italic sm:h-12 sm:w-12"
				>
					{section.letter}
				</span>
				<div
					class="text-surface-950-50 flex min-w-0 items-center text-2xl font-black wrap-anywhere uppercase italic"
				>
					{section.label}
				</div>
				<ul
					class="text-surface-800-200 col-span-2 m-0 min-w-0 list-disc space-y-1 pl-5 text-base leading-snug wrap-anywhere @[42rem]:col-span-1 @[42rem]:space-y-1.5 @[42rem]:leading-relaxed"
				>
					{#each section.points as point (point)}
						<li>{point}</li>
					{/each}
				</ul>
			</div>
		{/each}
	</div>
</div>
