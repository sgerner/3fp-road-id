<script>
	import { siStrava } from 'simple-icons';
	import BrandIcon from './BrandIcon.svelte';
	let { className = '', class: klass = '' } = $props();
</script>

<BrandIcon
	path={siStrava.path}
	title={siStrava.title}
	className={[className, klass].filter(Boolean).join(' ')}
/>
