<script>
	import { siX } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siX.path}
	title={siX.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
