<script>
	import { siBluesky } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siBluesky.path}
	title={siBluesky.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
