<script>
	import { siMastodon } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siMastodon.path}
	title={siMastodon.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
