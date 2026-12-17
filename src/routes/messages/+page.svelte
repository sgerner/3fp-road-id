<script>
	import { tick } from 'svelte';
	import { refreshPageData } from '#lib/client/navigation';
	import IconArrowLeft from '@lucide/svelte/icons/arrow-left';
	import IconArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import IconMessageCircle from '@lucide/svelte/icons/message-circle';
	import IconSend from '@lucide/svelte/icons/send';
	import IconShieldCheck from '@lucide/svelte/icons/shield-check';
	import { formatPhoneNumber } from '#lib/utils/phone';
	import { sanitizeAccountDisplayName } from '#lib/utils/profileWorkspace';
	import { SMS_STOP_FOOTER, measureSmsBudget, resolveSmsThreadReplyKind } from '#lib/utils/sms';

	const { data } = $props();
	const pageData = $derived(data ?? {});
	const canManageSms = $derived(Boolean(pageData.canManageSms));
	const serverThreads = $derived(pageData.threads ?? []);
	let selectedThreadId = $state('');
	let mobileThreadOpen = $state(false);
	/** @type {any} */
	let mobileBackButton = $state(null);
	/** @type {any} */
	let replyTextarea = $state(null);
	/** @type {any} */
	let messageListElement = $state(null);
	/** @type {any} */
	let activeThreadButton = null;
	let message = $state('');
	let sending = $state(false);
	let sendError = $state('');
	/** @type {Record<string, Array<Record<string, any>>>} */
	let pendingMessagesByThread = $state({});

	const threads = $derived.by(() =>
		serverThreads.map((thread) => {
			const baseMessages = Array.isArray(thread?.messages) ? thread.messages : [];
			const pendingItems = pendingMessagesByThread[thread?.id] ?? [];
			if (!pendingItems.length) return thread;

			const seenIds = new Set();
			const seenOutboxIds = new Set();
			for (const existing of baseMessages) {
				if (existing?.id) seenIds.add(existing.id);
				if (existing?.outbox_id) seenOutboxIds.add(existing.outbox_id);
			}

			const unmatchedPending = pendingItems.filter((item) => {
				if (item?.outbox_id && seenOutboxIds.has(item.outbox_id)) return false;
				if (item?.id && seenIds.has(item.id)) return false;
				return true;
			});
			if (!unmatchedPending.length) return thread;

			const mergedMessages = [...baseMessages, ...unmatchedPending].sort((left, right) => {
				const leftTime = Date.parse(left?.created_at || '') || 0;
				const rightTime = Date.parse(right?.created_at || '') || 0;
				return leftTime - rightTime;
			});
			const newestPending = unmatchedPending[unmatchedPending.length - 1];
			return {
				...thread,
				last_activity_at:
					newestPending?.created_at || thread.last_activity_at || thread.last_message_at,
				messages: mergedMessages
			};
		})
	);

	const hasThreadsWorkspace = $derived(
		Boolean(pageData.currentUser && !pageData.loadError && canManageSms && threads.length)
	);
	const selectedThread = $derived.by(() => {
		if (!threads.length) return null;
		return threads.find((thread) => thread.id === selectedThreadId) ?? threads[0];
	});
	const replyKind = $derived(resolveSmsThreadReplyKind(selectedThread));
	const replyKindLabel = $derived(
		replyKind === 'bike_valet' ? 'Bike valet coordination' : 'Admin update'
	);
	const selectedEligibility = $derived(threadReplyEligibility(selectedThread));
	const canReplySelected = $derived(selectedEligibility.can_reply);
	const smsBudget = $derived(measureSmsBudget(message, { appendStopFooter: true }));

	function threadReplyEligibility(thread) {
		if (!thread) {
			return {
				can_reply: false,
				reason: 'not_subscribed',
				subscription_status: null,
				required_category: 'admin_messages'
			};
		}
		if (thread.reply_eligibility && typeof thread.reply_eligibility === 'object') {
			return thread.reply_eligibility;
		}
		const requiredCategory =
			resolveSmsThreadReplyKind(thread) === 'bike_valet' ? 'bike_valet_messages' : 'admin_messages';
		const isOpen = String(thread.status || 'open').toLowerCase() === 'open';
		return {
			can_reply: isOpen,
			reason: isOpen ? 'eligible' : 'thread_closed',
			subscription_status: null,
			required_category: requiredCategory
		};
	}

	function eligibilityBadgeMeta(thread) {
		const eligibility = threadReplyEligibility(thread);
		if (eligibility.can_reply) {
			return {
				label: 'Open',
				tone: 'open'
			};
		}
		if (eligibility.reason === 'unsubscribed' || eligibility.reason === 'not_subscribed') {
			return {
				label: 'Unsubscribed',
				tone: 'danger'
			};
		}
		if (eligibility.reason === 'blocked') {
			return {
				label: 'Blocked',
				tone: 'danger'
			};
		}
		if (eligibility.reason === 'paused') {
			return {
				label: 'Paused',
				tone: 'warning'
			};
		}
		if (eligibility.reason === 'category_disabled') {
			return {
				label: 'Category off',
				tone: 'warning'
			};
		}
		return {
			label: 'Closed',
			tone: 'muted'
		};
	}

	function eligibilityCallout(thread) {
		const eligibility = threadReplyEligibility(thread);
		const recipient = participantName(thread) || 'this recipient';
		const requiredCategoryLabel =
			eligibility.required_category === 'bike_valet_messages'
				? 'bike valet SMS messages'
				: 'admin SMS messages';
		if (eligibility.reason === 'unsubscribed') {
			return {
				title: 'Replies blocked:',
				body: `Recipient opted out via STOP. Replies stay disabled until ${recipient} texts START or re-enables SMS updates at 3fp.org/profile#sms.`,
				placeholder: 'Replies unavailable while recipient is unsubscribed',
				tone: 'danger'
			};
		}
		if (eligibility.reason === 'paused') {
			return {
				title: 'Replies paused:',
				body: `SMS updates are paused for ${recipient}. Replies stay disabled until they re-enable SMS updates at 3fp.org/profile#sms.`,
				placeholder: 'Replies unavailable while SMS updates are paused',
				tone: 'warning'
			};
		}
		if (eligibility.reason === 'blocked') {
			return {
				title: 'Replies blocked:',
				body: `SMS delivery is blocked for this number. Replies cannot be queued.`,
				placeholder: 'Replies unavailable while number is blocked',
				tone: 'danger'
			};
		}
		if (eligibility.reason === 'category_disabled') {
			return {
				title: 'Category off:',
				body: `${recipient} turned off ${requiredCategoryLabel}. Replies stay disabled until they re-enable that category at 3fp.org/profile#sms.`,
				placeholder: `Replies unavailable while ${requiredCategoryLabel} are turned off`,
				tone: 'warning'
			};
		}
		if (eligibility.reason === 'thread_closed') {
			return {
				title: 'Conversation closed:',
				body: `This conversation is closed. Replies stay disabled unless ${recipient} starts a new SMS thread.`,
				placeholder: 'Replies unavailable on a closed conversation',
				tone: 'muted'
			};
		}
		return {
			title: 'Replies blocked:',
			body: `This number is not subscribed to 3FP SMS updates. Replies stay disabled until ${recipient} opts in at 3fp.org/profile#sms.`,
			placeholder: 'Replies unavailable while recipient is not subscribed',
			tone: 'danger'
		};
	}

	function participantName(thread) {
		return sanitizeAccountDisplayName(thread?.participant_name ?? '');
	}

	function participantRole(thread) {
		if (thread?.participant_role) return thread.participant_role;
		if (thread?.activity_event_id) return 'Rider';
		if (thread?.volunteer_event_id) return 'Volunteer';
		if (thread?.bike_valet_reference) return 'Valet guest';
		return 'Member';
	}

	function formattedPhone(thread) {
		if (!thread) return '';
		return (
			thread.formatted_phone ||
			formatPhoneNumber(String(thread.phone_e164 ?? '')) ||
			String(thread.phone_e164 ?? '')
		);
	}

	function threadLabel(thread) {
		if (!thread) return 'SMS conversation';
		return (
			participantName(thread) ||
			formattedPhone(thread) ||
			thread.subject ||
			`SMS ending ${String(thread.phone_e164 || '').slice(-4)}`
		);
	}

	function contextTitle(thread) {
		if (!thread) return '';
		if (thread.context_title) return thread.context_title;
		if (thread.bike_valet_reference) return `Claim ${thread.bike_valet_reference}`;
		if (thread.subject) return thread.subject;
		if (thread.activity_event_id) return 'Ride';
		if (thread.volunteer_event_id) return 'Volunteer event';
		return 'General SMS';
	}

	function formatLocalTimestamp(value, fallback = '') {
		if (!value) return fallback || '';
		const parsed = new Date(value);
		if (Number.isNaN(parsed.getTime())) return fallback || '';
		return new Intl.DateTimeFormat(undefined, {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		}).format(parsed);
	}

	function normalizedOutboundStatus(sms) {
		return String(sms?.status || sms?.provider_status || sms?.kind || '').toLowerCase();
	}

	function isFailedOutbound(sms) {
		if (sms?.direction !== 'outbound') return false;
		const status = normalizedOutboundStatus(sms);
		return status === 'failed' || status === 'undelivered';
	}

	function isCancelledOutbound(sms) {
		if (sms?.direction !== 'outbound') return false;
		const status = normalizedOutboundStatus(sms);
		return status === 'cancelled' || status === 'canceled';
	}

	function outboundStatusLabel(sms) {
		const status = normalizedOutboundStatus(sms);
		if (status === 'queued') return 'Queued';
		if (status === 'sending') return 'Sending';
		if (status === 'failed' || status === 'undelivered') return 'Failed';
		if (status === 'cancelled' || status === 'canceled') return 'Cancelled';
		if (status === 'delivered') return 'Delivered';
		if (status === 'auto_reply') return 'Auto-reply';
		if (status === 'sent') return 'Sent';
		return status ? status.replace(/_/g, ' ') : 'Sent';
	}

	function threadLatestOutboundState(thread) {
		const items = Array.isArray(thread?.messages) ? thread.messages : [];
		for (let idx = items.length - 1; idx >= 0; idx -= 1) {
			const item = items[idx];
			if (item?.direction !== 'outbound') continue;
			if (isFailedOutbound(item)) return 'Failed';
			const status = normalizedOutboundStatus(item);
			if (status === 'queued') return 'Queued';
			if (status === 'sending') return 'Sending';
			break;
		}
		return '';
	}

	async function restoreFailedMessage(sms) {
		const rawBody = String(sms?.body ?? '');
		const withoutFooter = rawBody.endsWith(SMS_STOP_FOOTER)
			? rawBody.slice(0, rawBody.length - SMS_STOP_FOOTER.length)
			: rawBody.replace(/\s+Reply STOP to opt out\.$/i, '');
		message = withoutFooter || rawBody;
		sendError = '';
		await tick();
		replyTextarea?.focus();
	}

	function scrollMessagesToBottom() {
		if (!messageListElement) return;
		messageListElement.scrollTop = messageListElement.scrollHeight;
	}

	async function selectThread(id, trigger) {
		selectedThreadId = id;
		activeThreadButton = trigger;
		mobileThreadOpen = true;
		sendError = '';
		await tick();
		scrollMessagesToBottom();
		if (mobileBackButton?.getClientRects().length) {
			mobileBackButton.focus({ preventScroll: true });
		}
	}

	async function showConversations() {
		mobileThreadOpen = false;
		sendError = '';
		await tick();
		activeThreadButton?.focus();
	}

	async function sendMessage() {
		if (
			!selectedThread?.id ||
			!canReplySelected ||
			!message.trim() ||
			smsBudget.overLimit ||
			sending
		)
			return;
		const targetThreadId = selectedThread.id;
		const submittedBody = message;
		sending = true;
		sendError = '';
		try {
			const response = await fetch(`/api/sms/threads/${targetThreadId}/messages`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ body: submittedBody })
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(payload?.error || 'Unable to queue SMS.');

			const nowIso = new Date().toISOString();
			const queuedItem =
				payload?.message ??
				(payload?.outbox
					? {
							id: `outbox:${payload.outbox.id}`,
							outbox_id: payload.outbox.id,
							thread_id: targetThreadId,
							direction: 'outbound',
							kind: payload.outbox.kind || replyKind,
							body: payload.outbox.body || submittedBody,
							status: payload.outbox.status || 'queued',
							provider_status: payload.outbox.provider_status || payload.outbox.status || 'queued',
							last_error: payload.outbox.last_error || null,
							created_at: payload.outbox.created_at || nowIso,
							from_outbox: true
						}
					: {
							id: `pending:${crypto.randomUUID()}`,
							outbox_id: null,
							thread_id: targetThreadId,
							direction: 'outbound',
							kind: replyKind,
							body: submittedBody,
							status: 'queued',
							provider_status: 'queued',
							last_error: null,
							created_at: nowIso,
							from_outbox: true
						});

			const existingPending = pendingMessagesByThread[targetThreadId] ?? [];
			const alreadyRecorded = existingPending.some(
				(item) =>
					(queuedItem.outbox_id && item.outbox_id === queuedItem.outbox_id) ||
					(queuedItem.id && item.id === queuedItem.id)
			);
			if (!alreadyRecorded) {
				pendingMessagesByThread = {
					...pendingMessagesByThread,
					[targetThreadId]: [...existingPending, queuedItem]
				};
			}

			message = '';
			await tick();
			scrollMessagesToBottom();
			await refreshPageData();
			await tick();
			scrollMessagesToBottom();
		} catch (error) {
			sendError = error?.message || 'Unable to queue SMS.';
		} finally {
			sending = false;
		}
	}
</script>

<svelte:head>
	<title>SMS inbox · 3 Feet Please</title>
	<meta name="description" content="Manage opted-in 3 Feet Please SMS conversations." />
	<meta name="robots" content="noindex,nofollow" />
</svelte:head>

<div
	class={`bg-surface-950 text-surface-50 -m-4 flex flex-col overflow-hidden ${
		hasThreadsWorkspace
			? 'h-[calc(100dvh-var(--app-header-height))]'
			: 'min-h-[calc(100dvh-var(--app-header-height))]'
	}`}
>
	<header
		class={`bg-surface-950 border-surface-800 shrink-0 border-b-2 ${
			mobileThreadOpen && hasThreadsWorkspace ? 'hidden lg:block' : ''
		}`}
	>
		<div class="px-6 py-6 sm:px-10 lg:px-14 lg:py-7">
			<div
				class="border-primary-500 flex flex-wrap items-center justify-between gap-4 border-l-4 pl-4 sm:pl-6"
			>
				<div class="min-w-0">
					<p
						class="text-primary-500 m-0 flex items-center gap-2.5 text-xs font-bold tracking-[0.22em] uppercase"
					>
						<span class="bg-tertiary-500 h-2.5 w-2.5" aria-hidden="true"></span>
						<span>Operations</span>
					</p>
					<h1
						id="inbox-heading"
						class="text-surface-50! m-0 mt-1 text-3xl leading-[0.94] font-black tracking-[-0.03em] uppercase italic sm:text-5xl"
					>
						SMS Inbox
					</h1>
					<p class="text-surface-300 m-0 mt-1.5 text-sm font-medium sm:text-base">
						Reply to opted-in riders and volunteers.
					</p>
				</div>

				<div class="flex flex-wrap items-center gap-3">
					{#if !canManageSms}
						<a
							class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2.5 text-xs font-black tracking-wide uppercase transition hover:no-underline"
							href="/profile#sms-heading"
						>
							<IconMessageCircle class="h-4 w-4" aria-hidden="true" />
							SMS updates
							<IconArrowUpRight class="h-4 w-4" aria-hidden="true" />
						</a>
					{/if}
					<a
						class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-2 border-2 px-4 py-2.5 text-xs font-black tracking-wide uppercase transition hover:no-underline"
						href="/privacy"
					>
						<IconShieldCheck class="h-4 w-4" aria-hidden="true" />
						SMS policy
						<IconArrowUpRight class="h-4 w-4" aria-hidden="true" />
					</a>
				</div>
			</div>
		</div>
	</header>

	{#if !pageData.currentUser}
		<section
			class="bg-surface-950 flex flex-1 flex-col justify-between gap-6 px-6 py-16 sm:px-10 lg:px-14 lg:py-24"
		>
			<span
				class="bg-tertiary-500 text-surface-950 flex h-14 w-14 items-center justify-center"
				aria-hidden="true"
			>
				<IconMessageCircle class="h-7 w-7" />
			</span>
			<div class="flex max-w-2xl flex-col gap-3">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Authentication Required
				</p>
				<h2
					class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-6xl"
				>
					Sign in to view messages
				</h2>
				<p class="text-surface-300 m-0 text-lg leading-relaxed">
					Only authenticated event admins and SMS managers can access conversations.
				</p>
				<button
					type="button"
					class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex w-fit items-center gap-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition"
					onclick={() => window.dispatchEvent(new Event('open-login'))}
				>
					Sign in
				</button>
			</div>
			<div
				class="mt-6 h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
				aria-hidden="true"
			></div>
		</section>
	{:else if pageData.loadError}
		<section
			class="bg-tertiary-500 text-surface-950 px-6 py-10 text-base font-black uppercase sm:px-10 lg:px-14"
		>
			{pageData.loadError}
		</section>
	{:else if !canManageSms}
		<section
			class="bg-surface-950 flex flex-1 flex-col justify-between gap-6 px-6 py-16 sm:px-10 lg:px-14 lg:py-24"
		>
			<span
				class="bg-secondary-500 text-primary-500 flex h-14 w-14 items-center justify-center"
				aria-hidden="true"
			>
				<IconMessageCircle class="h-7 w-7" />
			</span>
			<div class="flex max-w-2xl flex-col gap-3">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Optional notifications
				</p>
				<h2
					class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-6xl"
				>
					Manage SMS updates
				</h2>
				<p class="text-surface-300 m-0 text-lg leading-relaxed">
					This inbox is reserved for ride, volunteer, and group SMS managers. Choose the kinds of 3
					Feet Please messages you want to receive—such as ride reminders, volunteer shifts, admin
					updates, and bike valet coordination—on your profile.
				</p>
				<a
					href="/profile#sms-heading"
					class="group bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex w-fit items-center gap-2 px-6 py-3 text-sm font-black tracking-wide uppercase transition hover:no-underline"
				>
					Go to SMS updates
					<IconArrowUpRight
						class="h-4 w-4 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
						aria-hidden="true"
					/>
				</a>
			</div>
			<div
				class="mt-6 h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
				aria-hidden="true"
			></div>
		</section>
	{:else if !threads.length}
		<section class="bg-surface-950 flex flex-col gap-6 px-6 py-16 sm:px-10 lg:px-14 lg:py-24">
			<span
				class="bg-secondary-500 text-primary-500 flex h-14 w-14 items-center justify-center"
				aria-hidden="true"
			>
				<IconMessageCircle class="h-7 w-7" />
			</span>
			<div class="flex max-w-2xl flex-col gap-3">
				<p class="text-primary-500 m-0 text-xs font-bold tracking-[0.22em] uppercase">
					Queue Empty
				</p>
				<h2
					class="text-surface-50! m-0 text-4xl leading-[0.92] font-black tracking-[-0.03em] uppercase italic sm:text-6xl"
				>
					No SMS conversations yet
				</h2>
				<p class="text-surface-300 m-0 text-lg leading-relaxed">
					Opted-in ride and volunteer conversations will appear here.
				</p>
			</div>
			<div
				class="mt-6 h-1.5 bg-[repeating-linear-gradient(90deg,var(--color-primary-500)_0_56px,transparent_56px_96px)]"
				aria-hidden="true"
			></div>
		</section>
	{:else}
		<div
			class="bg-surface-950 grid min-h-0 flex-1 lg:grid-cols-[minmax(19rem,0.36fr)_minmax(0,1fr)]"
		>
			<aside
				class={`${mobileThreadOpen ? 'hidden' : 'flex'} lg:border-surface-800 min-h-0 flex-col lg:flex lg:border-r-2`}
				aria-label="SMS conversations"
			>
				<div
					class="bg-secondary-500 text-surface-50 flex shrink-0 items-center justify-between gap-2 px-6 py-3.5 text-xs font-black tracking-[0.22em] uppercase"
				>
					<span>Conversations</span>
					<span class="tabular-nums opacity-85">{threads.length}</span>
				</div>
				<div class="divide-surface-800 flex min-h-0 flex-1 flex-col divide-y overflow-y-auto">
					{#each threads as thread, index (thread.id)}
						{@const active = selectedThread?.id === thread.id}
						{@const role = participantRole(thread)}
						{@const eligibility = threadReplyEligibility(thread)}
						{@const eligibilityBadge = eligibilityBadgeMeta(thread)}
						{@const pendingState = threadLatestOutboundState(thread)}
						{@const threadTimestamp = formatLocalTimestamp(
							thread.last_activity_at || thread.last_message_at,
							thread.formatted_last_message_at
						)}
						<button
							type="button"
							class={`flex w-full items-start gap-4 px-6 py-4 text-left transition ${
								active
									? 'bg-primary-500 text-surface-950'
									: 'bg-surface-950 text-surface-50 hover:bg-surface-900'
							}`}
							aria-pressed={active}
							onclick={(event) => selectThread(thread.id, event.currentTarget)}
						>
							<span
								class={`w-7 shrink-0 text-lg font-black italic tabular-nums ${
									active ? 'text-secondary-500' : 'text-tertiary-500'
								}`}
							>
								{String(index + 1).padStart(2, '0')}
							</span>
							<div class="min-w-0 flex-1">
								<div class="flex items-center justify-between gap-2">
									<span class="truncate text-base font-black uppercase">
										{threadLabel(thread)}
									</span>
									<span
										class={`shrink-0 border px-1.5 py-0.5 text-[0.65rem] font-black tracking-widest uppercase ${
											active
												? 'border-surface-950 bg-surface-950 text-primary-500'
												: 'border-surface-700 bg-surface-900 text-surface-200'
										}`}
									>
										{role}
									</span>
								</div>
								<div class="mt-1 truncate text-xs font-bold">
									{contextTitle(thread)}
								</div>
								<div
									class="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs opacity-90"
								>
									<span class="tabular-nums">{formattedPhone(thread)}</span>
									{#if !eligibility.can_reply}
										<span
											class={`px-1.5 py-0.5 text-[0.65rem] font-black tracking-wider uppercase ${
												eligibilityBadge.tone === 'danger'
													? 'bg-tertiary-500 text-surface-950'
													: eligibilityBadge.tone === 'warning'
														? active
															? 'border-surface-950 bg-surface-950 text-primary-500 border'
															: 'border-primary-500 text-primary-500 border'
														: active
															? 'bg-surface-950 text-surface-50'
															: 'border-surface-600 text-surface-200 border'
											}`}
										>
											{eligibilityBadge.label}
										</span>
									{:else if pendingState === 'Failed'}
										<span
											class="bg-tertiary-500 text-surface-950 px-1.5 py-0.5 text-[0.65rem] font-black tracking-wider uppercase"
										>
											Failed
										</span>
									{:else if pendingState === 'Queued' || pendingState === 'Sending'}
										<span
											class={`px-1.5 py-0.5 text-[0.65rem] font-black tracking-wider uppercase ${
												active
													? 'bg-surface-950 text-primary-500'
													: 'bg-primary-500 text-surface-950'
											}`}
										>
											{pendingState}
										</span>
									{:else}
										<span class="tabular-nums">
											{thread.messages?.length || 0} msgs{#if threadTimestamp}
												· {threadTimestamp}{/if}
										</span>
									{/if}
								</div>
							</div>
						</button>
					{/each}
				</div>
			</aside>

			<section
				class={`${mobileThreadOpen ? 'flex' : 'hidden'} min-h-0 flex-col lg:flex`}
				aria-label="Selected SMS conversation"
			>
				{#if selectedThread}
					{@const activeRole = participantRole(selectedThread)}
					{@const activeName = participantName(selectedThread)}
					{@const activeEligibilityBadge = eligibilityBadgeMeta(selectedThread)}
					{@const activeCallout = eligibilityCallout(selectedThread)}
					{@const activeTimestamp = formatLocalTimestamp(
						selectedThread.last_activity_at || selectedThread.last_message_at,
						selectedThread.formatted_last_message_at
					)}
					<header
						class="bg-surface-900 border-surface-800 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b-2 px-4 py-2 sm:gap-4 sm:px-10 sm:py-4"
					>
						<button
							type="button"
							class="border-surface-600 text-surface-50 hover:border-primary-500 hover:text-primary-500 order-1 inline-flex min-h-11 items-center gap-1.5 border-2 px-2.5 py-2 text-[0.7rem] font-black uppercase transition sm:gap-2 sm:px-3 sm:text-xs lg:hidden"
							bind:this={mobileBackButton}
							onclick={showConversations}
						>
							<IconArrowLeft class="h-4 w-4" aria-hidden="true" />
							Conversations
						</button>

						<div class="order-3 min-w-0 basis-full lg:order-2 lg:flex-1 lg:basis-auto">
							<div class="flex flex-wrap items-center gap-2 sm:gap-2.5">
								<h2 class="text-surface-50! m-0 text-lg font-black uppercase sm:text-2xl">
									{threadLabel(selectedThread)}
								</h2>
								<span
									class={`px-2 py-0.5 text-[0.68rem] font-black tracking-[0.18em] uppercase sm:px-2.5 ${
										activeEligibilityBadge.tone === 'open'
											? 'bg-primary-500 text-surface-950'
											: activeEligibilityBadge.tone === 'danger'
												? 'bg-tertiary-500 text-surface-950'
												: activeEligibilityBadge.tone === 'warning'
													? 'border-primary-500 bg-surface-950 text-primary-500 border-2'
													: 'border-surface-500 bg-surface-950 text-surface-200 border-2'
									}`}
								>
									{activeEligibilityBadge.label}
								</span>
							</div>
							<p
								class="text-surface-300 m-0 mt-0.5 text-[0.7rem] leading-tight font-bold tracking-wide sm:mt-1 sm:text-xs"
							>
								<span class="tabular-nums">{formattedPhone(selectedThread)}</span>
								<span> · {activeRole}</span>
								<span> · {contextTitle(selectedThread)}</span>
								{#if activeTimestamp}
									<span class="tabular-nums"> · {activeTimestamp}</span>
								{/if}
							</p>
						</div>

						{#if selectedThread.context_href}
							<a
								href={selectedThread.context_href}
								class="border-surface-600 bg-surface-950 text-primary-500 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 order-2 inline-flex min-h-11 items-center gap-1.5 border-2 px-2.5 py-2 text-[0.7rem] font-black tracking-normal uppercase transition hover:no-underline sm:gap-2 sm:px-3.5 sm:text-xs sm:tracking-wide lg:order-3"
							>
								{selectedThread.context_link_label || 'Open event'}
								<IconArrowUpRight class="h-4 w-4" aria-hidden="true" />
							</a>
						{/if}
					</header>

					<div
						bind:this={messageListElement}
						class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 sm:px-10 sm:py-6"
					>
						{#each selectedThread.messages ?? [] as sms, idx (sms.id ?? sms.outbox_id ?? idx)}
							{@const msgTimestamp = formatLocalTimestamp(
								sms.sent_at || sms.created_at,
								sms.formatted_timestamp
							)}
							{#if sms.direction === 'outbound' && isCancelledOutbound(sms)}
								<div class="flex flex-col items-end">
									<div
										class="bg-surface-900 text-surface-50 border-surface-700 border-t-tertiary-500 max-w-[min(38rem,90%)] border border-t-4 p-4"
									>
										<div class="text-sm font-medium break-words whitespace-pre-wrap">
											{sms.body}
										</div>
										<div
											class="border-surface-800 mt-3 flex flex-wrap items-center justify-between gap-4 border-t pt-2 text-[0.68rem] font-bold tracking-wider uppercase"
										>
											<div class="flex items-center gap-2">
												<span class="text-surface-300">3FP</span>
												<span
													class="bg-tertiary-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-widest uppercase"
												>
													Cancelled
												</span>
											</div>
											{#if msgTimestamp}
												<span class="text-surface-300 tabular-nums">{msgTimestamp}</span>
											{/if}
										</div>
									</div>
									<p class="text-surface-300 m-0 mt-1.5 text-xs font-medium">
										{sms.last_error || 'Cancelled before delivery.'}
									</p>
								</div>
							{:else if sms.direction === 'outbound' && isFailedOutbound(sms)}
								<div class="flex justify-end">
									<div
										class="bg-surface-900 text-surface-50 border-surface-700 border-t-tertiary-500 max-w-[min(38rem,90%)] border border-t-4 p-4"
									>
										<div class="text-sm font-medium break-words whitespace-pre-wrap">
											{sms.body}
										</div>
										<div
											class="mt-2.5 flex flex-wrap items-center gap-2 text-[0.68rem] font-bold tracking-wider uppercase"
										>
											<span class="text-surface-300">3FP</span>
											<span
												class="bg-tertiary-500 text-surface-950 px-2 py-0.5 text-[0.65rem] font-black tracking-widest uppercase"
											>
												Failed
											</span>
											{#if msgTimestamp}
												<span class="text-surface-300 tabular-nums">{msgTimestamp}</span>
											{/if}
										</div>
										<p class="text-tertiary-400 m-0 mt-2 text-xs font-bold">
											{sms.last_error || 'Provider rejected message delivery.'}
										</p>
										<div class="mt-3">
											<button
												type="button"
												class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500 inline-flex min-h-11 items-center gap-1.5 border px-3 py-2 text-xs font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-50"
												disabled={!canReplySelected}
												onclick={() => restoreFailedMessage(sms)}
											>
												Restore to composer
											</button>
										</div>
									</div>
								</div>
							{:else if sms.direction === 'outbound'}
								{@const statusLabel = outboundStatusLabel(sms)}
								<div class="flex justify-end">
									<div class="bg-primary-500 text-surface-950 max-w-[min(38rem,90%)] p-4">
										<div class="text-sm font-medium break-words whitespace-pre-wrap">
											{sms.body}
										</div>
										<div
											class="mt-2.5 flex flex-wrap items-center gap-2 text-[0.68rem] font-bold tracking-wider uppercase"
										>
											<span>3FP</span>
											<span
												class="bg-surface-950 text-primary-500 px-2 py-0.5 text-[0.65rem] font-black tracking-widest uppercase"
											>
												{statusLabel}
											</span>
											{#if msgTimestamp}
												<span class="tabular-nums opacity-85">{msgTimestamp}</span>
											{/if}
										</div>
									</div>
								</div>
							{:else}
								<div class="flex justify-start">
									<div class="bg-secondary-500 text-surface-50 max-w-[min(38rem,90%)] p-4">
										<div class="text-sm font-medium break-words whitespace-pre-wrap">
											{sms.body}
										</div>
										<div
											class="mt-2.5 flex flex-wrap items-center gap-1.5 text-[0.68rem] font-bold tracking-wider uppercase opacity-90"
										>
											<span>{activeRole}</span>
											{#if activeName}
												<span>· {activeName}</span>
											{/if}
											<span>
												· {sms.provider_status === 'received'
													? 'Received'
													: sms.provider_status || sms.kind}
											</span>
											{#if msgTimestamp}
												<span class="tabular-nums">· {msgTimestamp}</span>
											{/if}
										</div>
									</div>
								</div>
							{/if}
						{/each}
					</div>

					<form
						class="bg-surface-900 border-surface-800 flex shrink-0 flex-col gap-1.5 border-t-2 px-4 py-2 sm:gap-4 sm:px-10 sm:py-5"
						onsubmit={(event) => {
							event.preventDefault();
							sendMessage();
						}}
					>
						{#if !canReplySelected}
							<div
								id="sms-reply-blocked"
								role="status"
								class={`bg-surface-950 border-surface-700 border border-t-4 p-2 sm:p-3.5 ${
									activeCallout.tone === 'danger'
										? 'border-t-tertiary-500'
										: activeCallout.tone === 'warning'
											? 'border-t-primary-500'
											: 'border-t-surface-500'
								}`}
							>
								<p
									class="text-surface-50 m-0 text-[0.7rem] leading-snug sm:text-sm sm:leading-relaxed"
								>
									<span
										class={`mr-1.5 font-black tracking-[0.14em] uppercase ${
											activeCallout.tone === 'danger'
												? 'text-tertiary-400'
												: activeCallout.tone === 'warning'
													? 'text-primary-500'
													: 'text-surface-200'
										}`}
									>
										{activeCallout.title}
									</span>
									{activeCallout.body}
								</p>
							</div>
						{/if}
						<div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 sm:gap-3">
							<div class="flex flex-wrap items-center gap-1.5 text-[0.7rem] sm:gap-2 sm:text-xs">
								<span class="text-primary-500 font-bold tracking-[0.22em] uppercase">
									Reply category
								</span>
								<span
									class="bg-surface-950 border-surface-700 text-surface-50 border px-2 py-0.5 font-black tracking-wide uppercase sm:px-2.5 sm:py-1"
								>
									{replyKindLabel}
								</span>
							</div>
							<span
								id="sms-reply-budget"
								aria-live="polite"
								class={`text-[0.7rem] font-black tabular-nums sm:text-xs ${
									smsBudget.overLimit ? 'text-tertiary-500' : 'text-surface-300'
								}`}
							>
								{#if smsBudget.remainingUnits >= 0}
									{smsBudget.encoding} · {smsBudget.remainingUnits}
									{smsBudget.encoding === 'GSM-7'
										? smsBudget.remainingUnits === 1
											? 'unit'
											: 'units'
										: smsBudget.remainingUnits === 1
											? 'char'
											: 'chars'} left · {smsBudget.segments}/{smsBudget.maxSegments} segments
								{:else}
									{smsBudget.encoding} · {Math.abs(smsBudget.remainingUnits)} over limit · {smsBudget.segments}/{smsBudget.maxSegments}
									segments
								{/if}
							</span>
						</div>
						<label class="sr-only" for="sms-reply">Message text</label>
						<textarea
							id="sms-reply"
							bind:this={replyTextarea}
							class="bg-surface-950 border-surface-700 text-surface-50 focus:border-primary-500 focus-visible:outline-primary-500 min-h-16 w-full border-2 p-2 text-sm focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-24 sm:p-3"
							bind:value={message}
							disabled={!canReplySelected || sending}
							aria-invalid={smsBudget.overLimit}
							aria-describedby={canReplySelected
								? 'sms-reply-budget sms-reply-help'
								: 'sms-reply-blocked sms-reply-budget sms-reply-help'}
							placeholder={canReplySelected
								? 'Write a plain-text reply…'
								: activeCallout.placeholder}></textarea>
						<div class="flex flex-wrap items-center justify-between gap-2 sm:gap-4">
							<p
								id="sms-reply-help"
								class="text-surface-300 m-0 max-w-xl text-[0.7rem] leading-tight sm:text-xs"
							>
								No photos or files. Links must be to 3fp.org.
								{#if smsBudget.footerIncluded}
									Includes 23-character “Reply STOP to opt out.” footer.
								{:else}
									Reply STOP opt-out text included.
								{/if}
							</p>
							<button
								class="bg-primary-500 text-surface-950 hover:bg-surface-50 inline-flex min-h-11 items-center gap-2 px-4 py-2 text-xs font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-50 sm:px-6 sm:py-3 sm:text-sm"
								type="submit"
								disabled={!canReplySelected || sending || !message.trim() || smsBudget.overLimit}
							>
								<IconSend class="h-4 w-4" aria-hidden="true" />
								{sending ? 'Queueing…' : 'Queue reply'}
							</button>
						</div>
						{#if sendError}
							<p
								role="alert"
								class="bg-tertiary-500 text-surface-950 m-0 px-4 py-2 text-sm font-bold"
							>
								{sendError}
							</p>
						{/if}
					</form>
				{/if}
			</section>
		</div>
	{/if}
</div>
