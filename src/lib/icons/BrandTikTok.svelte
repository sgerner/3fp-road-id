<script>
	import { siTiktok } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siTiktok.path}
	title={siTiktok.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
