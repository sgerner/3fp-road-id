<script>
	/**
	 * Reusable component for "Crash Response" advice.
	 * Import into any Svelte page to display these tips.
	 */
	/** @type {{ showHeader?: boolean }} */
	let { showHeader = true } = $props();

	const CRASH_STEPS = [
		{
			number: 1,
			title: 'Stay Safe Assess Injury',
			points: [
				'Move out of traffic if possible',
				'Check yourself and others for injuries',
				'Call for medical help if needed'
			]
		},
		{
			number: 2,
			title: 'Call Police & Report',
			points: [
				'Always report the crash, even if minor',
				'Provide facts, but do not admit any fault',
				'Ask how to obtain a copy of the report'
			]
		},
		{
			number: 3,
			title: 'Gather Information',
			points: [
				'Driver’s name, contact, license & insurance',
				'Witness names & phone numbers',
				'Photos of scene, vehicle/bike & injuries'
			]
		},
		{
			number: 4,
			title: 'Seek Medical Attention',
			points: [
				'Injuries can appear hours or days later',
				'Keep records of all medical visits',
				'Save damaged gear and clothing'
			]
		},
		{
			number: 5,
			title: 'Protect Your Rights',
			points: [
				'Avoid quick settlements or signing anything',
				'Contact a lawyer if unsure (e.g., bikelaw.com)',
				'Report unsafe road conditions to local authorities'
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
				Five Critical Steps
			</p>
			<h2
				class="text-surface-950-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
			>
				Crash Response
			</h2>
		</div>
	{/if}

	<div class="border-surface-950-50 @container flex min-w-0 flex-col border-t-2">
		{#each CRASH_STEPS as step (step.number)}
			<div
				class="border-surface-200-800 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 border-b py-4 @[42rem]:grid-cols-[4.5rem_minmax(0,16rem)_minmax(0,1fr)] @[42rem]:gap-6 @[42rem]:py-6"
			>
				<span
					class="bg-tertiary-500 text-surface-950 flex h-9 w-9 items-center justify-center text-2xl leading-none font-black italic tabular-nums sm:h-12 sm:w-12"
				>
					{String(step.number).padStart(2, '0')}
				</span>
				<div
					class="text-surface-950-50 flex min-w-0 items-center text-xl font-black wrap-anywhere uppercase"
				>
					{step.title}
				</div>
				<ul
					class="text-surface-800-200 col-span-2 m-0 min-w-0 list-disc space-y-1 pl-5 text-base leading-snug wrap-anywhere @[42rem]:col-span-1 @[42rem]:space-y-1.5 @[42rem]:leading-relaxed"
				>
					{#each step.points as point (point)}
						<li>{point}</li>
					{/each}
				</ul>
			</div>
		{/each}
	</div>

	<p class="text-surface-700-300 m-0 text-sm">
		For more tips & info, visit
		<a href="/learn" class="text-secondary-700 dark:text-primary-500 font-bold underline"
			>cycling safety guides</a
		>
	</p>
</div>
