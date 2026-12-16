<script lang="ts">
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { UI_TEXT } from '$lib/constants/ui-text';
</script>

<svelte:head>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="card p-12 text-center space-y-6">
	<h2 class="h2 font-bold">{page.error?.message ?? UI_TEXT.sharedAddressInvalid}</h2>
	<a href={resolve('/')} class="btn variant-filled-primary">{UI_TEXT.goHome}</a>
</div>
