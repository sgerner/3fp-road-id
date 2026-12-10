<script>
	import { siYoutube } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siYoutube.path}
	title={siYoutube.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
