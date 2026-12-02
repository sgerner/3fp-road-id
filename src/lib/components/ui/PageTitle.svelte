<script>
	import { cleanSeoText, resolvePageTitle, SITE_NAME } from '#lib/seo';

	/**
	 * @type {{
	 *   title: string,
	 *   context?: string,
	 *   separator?: string,
	 *   suffix?: string,
	 *   description?: string
	 * }}
	 */
	let { title, context = SITE_NAME, separator = ' · ', suffix = '', description = '' } = $props();

	const resolvedTitle = $derived(resolvePageTitle({ title, context, separator, suffix }));
	const resolvedDescription = $derived(cleanSeoText(description));
</script>

<svelte:head>
	<title>{resolvedTitle}</title>
	{#if resolvedDescription}
		<meta name="description" content={resolvedDescription} />
	{/if}
</svelte:head>
