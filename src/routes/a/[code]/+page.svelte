<script lang="ts">
	import type { SavedAddress } from '$lib/types/address';
	import type { PageData } from './$types';
	import { resolve } from '$app/paths';
	import { addressStatusStore, scheduleCacheStore } from '$lib/stores/address-status';
	import { UI_TEXT } from '$lib/constants/ui-text';
	import AddressCard from '$lib/components/composite/AddressCard.svelte';
	import PullToRefresh from '$lib/components/composite/PullToRefresh.svelte';

	let { data }: { data: PageData } = $props();

	// A stable id derived from the link, so the status cache and the
	// schedule expand state work as for a saved address
	const address = $derived<SavedAddress>({
		...data.address,
		id: `shared:${data.code}`,
		createdAt: 0,
	});

	const entry = $derived($addressStatusStore.get(address.id));
	const isRefreshing = $derived(entry?.loading ?? false);

	$effect(() => {
		addressStatusStore.fetchStatus(address);
	});

	async function handleRefresh() {
		await addressStatusStore.fetchStatus(address);
	}
</script>

<svelte:head>
	<title>{address.label || address.street}, {address.building} — {UI_TEXT.appTitle}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<PullToRefresh onRefresh={handleRefresh} {isRefreshing}>
	<div class="space-y-4">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<a href={resolve('/')} class="btn btn-sm variant-ghost-surface flex items-center gap-1">
				<svg
					xmlns="http://www.w3.org/2000/svg"
					fill="none"
					viewBox="0 0 24 24"
					stroke-width="2"
					stroke="currentColor"
					class="w-4 h-4"
					aria-hidden="true"
				>
					<path stroke-linecap="round" stroke-linejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
				</svg>
				<span>{UI_TEXT.goHome}</span>
			</a>
			<span class="text-sm text-surface-600-300-token">{UI_TEXT.sharedAddressHint}</span>
		</div>

		<div class="max-w-md mx-auto">
			<AddressCard
				{address}
				status={entry?.status ?? null}
				loading={entry?.loading ?? true}
				error={entry?.error}
				fetchedAt={entry?.fetchedAt}
				schedules={$scheduleCacheStore?.schedules ?? null}
				tomorrowUpdated={$scheduleCacheStore?.tomorrowUpdated ?? null}
			/>
		</div>
	</div>
</PullToRefresh>
