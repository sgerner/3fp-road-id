<script>
	/**
	 * @typedef {{
	 *   label: string,
	 *   href: string,
	 *   icon?: import('svelte').Component<any>,
	 *   tone?: string,
	 *   match?: string,
	 *   disabled?: boolean,
	 *   disabledTitle?: string,
	 *   title?: string
	 * }} SecondaryNavItem
	 */

	/**
	 * @type {{
	 *   title: string,
	 *   ariaLabel: string,
	 *   sections?: Array<{ label?: string, items?: SecondaryNavItem[] }>,
	 *   pathname?: string,
	 *   hideOnMobile?: boolean
	 * }}
	 */
	let { title, ariaLabel, sections = [], pathname = '', hideOnMobile = false } = $props();

	function isActive(item) {
		if (!item?.href || item?.disabled) return false;
		if (item.match === 'prefix') {
			return pathname === item.href || pathname.startsWith(`${item.href}/`);
		}
		return pathname === item.href;
	}

	function itemClass(item) {
		const base =
			'inline-flex min-h-11 min-w-11 max-w-full shrink-0 items-center gap-2 px-3.5 py-2 text-xs font-black tracking-[0.14em] whitespace-nowrap uppercase hover:no-underline motion-safe:transition';
		if (item?.disabled) {
			return `${base} border-surface-500 text-surface-300 cursor-not-allowed border-2 border-dashed select-none`;
		}
		if (isActive(item)) {
			return `${base} bg-primary-500 text-surface-950`;
		}
		if (item?.tone === 'secondary') {
			return `${base} bg-secondary-500 text-surface-50 hover:bg-primary-500 hover:text-surface-950`;
		}
		if (item?.tone === 'tertiary') {
			return `${base} bg-tertiary-500 text-surface-950 hover:bg-primary-500`;
		}
		return `${base} border-surface-500 text-surface-50 hover:border-primary-500 hover:text-primary-500 border-2`;
	}

	const activeScrollKey = $derived(
		`${pathname}::${(sections ?? [])
			.flatMap((section) => section?.items ?? [])
			.map(
				(item) => `${item?.href ?? ''}:${isActive(item) ? '1' : '0'}:${item?.disabled ? 'd' : 'e'}`
			)
			.join('|')}`
	);

	/** @type {Promise<typeof import('#lib/client/horizontalScrollAlign.js')> | null} */
	let scrollAlignModulePromise = null;

	/**
	 * @param {HTMLElement} node
	 * @param {string} key
	 */
	function syncMobileRailScroll(node, key) {
		/** @type {{ update?: (nextParams?: any) => void, destroy?: () => void } | null} */
		let inner = null;
		let latestKey = key;
		let pendingUpdate = false;
		let destroyed = false;

		scrollAlignModulePromise ??= import('#lib/client/horizontalScrollAlign.js');
		scrollAlignModulePromise.then(({ horizontalScrollAlign }) => {
			if (destroyed) return;
			inner = horizontalScrollAlign(node, latestKey);
			if (pendingUpdate) {
				inner?.update?.(latestKey);
			}
		});

		return {
			/** @param {string} nextKey */
			update(nextKey) {
				latestKey = nextKey;
				if (inner) {
					inner.update?.(nextKey);
				} else {
					pendingUpdate = true;
				}
			},
			destroy() {
				destroyed = true;
				inner?.destroy?.();
			}
		};
	}
</script>

{#snippet navItems(items, labelClass)}
	{#each items as item (item.href || item.label)}
		{#if item.disabled}
			<span
				role="link"
				aria-disabled="true"
				class={itemClass(item)}
				title={item.disabledTitle || item.title || item.label}
			>
				{#if item.icon}
					<item.icon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
				{/if}
				<span class="block {labelClass}">{item.label}</span>
			</span>
		{:else}
			<a
				href={item.href}
				class={itemClass(item)}
				aria-current={isActive(item) ? 'page' : undefined}
				title={item.title || item.label}
			>
				{#if item.icon}
					<item.icon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
				{/if}
				<span class="block {labelClass}">{item.label}</span>
			</a>
		{/if}
	{/each}
{/snippet}

{#if Array.isArray(sections) && sections.some((section) => section?.items?.length)}
	<nav
		use:syncMobileRailScroll={activeScrollKey}
		aria-label={ariaLabel}
		class="bg-surface-950 text-surface-50 border-surface-800 -mx-4 -mt-4 mb-4 flex flex-nowrap items-center justify-start gap-2 border-b-[3px] px-4 py-1.5 max-md:[scrollbar-width:thin] max-md:overflow-x-auto md:flex-wrap md:justify-between md:gap-3 md:px-10 md:py-3 lg:px-14{hideOnMobile
			? ' max-md:hidden'
			: ''}"
	>
		<div
			class="flex shrink-0 flex-nowrap items-center gap-2 md:max-w-full md:min-w-0 md:shrink md:flex-wrap md:gap-3"
		>
			<span
				class="text-primary-500 mr-1 flex shrink-0 items-center gap-2 text-xs font-bold tracking-[0.22em] whitespace-nowrap uppercase md:mr-2"
			>
				<span class="bg-tertiary-500 h-2.5 w-2.5 shrink-0" aria-hidden="true"></span>
				{title}
			</span>
			{@render navItems(sections[0]?.items ?? [], 'max-w-[12rem] truncate sm:max-w-[16.5rem]')}
		</div>

		{#if sections.slice(1).some((section) => section?.items?.length)}
			<div
				class="flex shrink-0 flex-nowrap items-center gap-2 md:max-w-full md:min-w-0 md:shrink md:flex-wrap md:gap-4"
			>
				{#each sections
					.slice(1)
					.filter((section) => section?.items?.length) as section, idx (section.label || idx)}
					<div
						class="max-md:border-surface-800 flex shrink-0 flex-nowrap items-center gap-2 max-md:border-l-2 max-md:pl-3 md:max-w-full md:min-w-0 md:shrink md:flex-wrap"
					>
						{#if section.label}
							<span
								class="text-surface-300 shrink-0 text-[0.65rem] font-bold tracking-[0.22em] whitespace-nowrap uppercase"
							>
								{section.label}
							</span>
						{/if}
						{@render navItems(section.items ?? [], 'max-w-[8rem] truncate sm:max-w-[12rem]')}
					</div>
				{/each}
			</div>
		{/if}
	</nav>
{/if}
