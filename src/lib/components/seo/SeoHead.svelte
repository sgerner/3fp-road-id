<script>
	import { toJsonLd } from '#lib/seo';

	/** @type {{ title: string, description: string, canonicalUrl: string, structuredData: unknown, image?: string, imageAlt?: string, ogType?: string, siteName?: string, noindex?: boolean, nofollow?: boolean, children?: import('svelte').Snippet }} */
	let {
		title,
		description,
		canonicalUrl,
		structuredData,
		image = '',
		imageAlt = '',
		ogType = 'website',
		siteName = '3 Feet Please',
		noindex = false,
		nofollow = false,
		children = undefined
	} = $props();
</script>

<svelte:head>
	<title>{title}</title>
	<meta name="description" content={description} />
	<meta
		name="robots"
		content={noindex && nofollow
			? 'noindex,nofollow'
			: `${noindex ? 'noindex' : 'index'},${nofollow ? 'nofollow' : 'follow'},max-image-preview:large,max-snippet:-1,max-video-preview:-1`}
	/>
	<link rel="canonical" href={canonicalUrl} />
	{@render children?.()}
	<meta property="og:type" content={ogType} />
	<meta property="og:site_name" content={siteName} />
	<meta property="og:title" content={title} />
	<meta property="og:description" content={description} />
	<meta property="og:url" content={canonicalUrl} />
	{#if image}
		<meta property="og:image" content={image} />
		{#if imageAlt}
			<meta property="og:image:alt" content={imageAlt} />
		{/if}
	{/if}
	<meta name="twitter:card" content={image ? 'summary_large_image' : 'summary'} />
	<meta name="twitter:title" content={title} />
	<meta name="twitter:description" content={description} />
	{#if image}
		<meta name="twitter:image" content={image} />
	{/if}
	{@html '<script type="application/ld+json">' + toJsonLd(structuredData) + '</script>'}
</svelte:head>
