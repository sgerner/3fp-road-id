<script>
	let {
		path = '',
		title = '',
		className = '',
		class: klass = '',
		ariaLabel = undefined
	} = $props();
</script>

<svg
	class={[className, klass].filter(Boolean).join(' ')}
	role="img"
	aria-label={ariaLabel ?? (title || undefined)}
	viewBox="0 0 24 24"
	xmlns="http://www.w3.org/2000/svg"
	fill="currentColor"
>
	<path d={path} />
</svg>
