<script>
	import { siDiscord } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siDiscord.path}
	title={siDiscord.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
