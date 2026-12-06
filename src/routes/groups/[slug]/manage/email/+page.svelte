<script>
	import { beforeNavigate } from '$app/navigation';
	import { onMount, untrack } from 'svelte';
	import {
		guardUnsavedNavigation,
		replaceShallowQueryParam,
		replaceShallowState
	} from '#lib/client/navigation';
	import IconBadgeCheck from '@lucide/svelte/icons/badge-check';
	import IconCalendarClock from '@lucide/svelte/icons/calendar-clock';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconCircleAlert from '@lucide/svelte/icons/circle-alert';
	import IconClock from '@lucide/svelte/icons/clock-3';
	import IconCopy from '@lucide/svelte/icons/copy';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconGlobe from '@lucide/svelte/icons/earth';
	import IconHistory from '@lucide/svelte/icons/rotate-ccw-clock';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconPalette from '@lucide/svelte/icons/palette';
	import IconRefresh from '@lucide/svelte/icons/refresh-cw';
	import IconSave from '@lucide/svelte/icons/save';
	import IconSend from '@lucide/svelte/icons/send';
	import IconSettings from '@lucide/svelte/icons/settings-2';
	import IconTriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import IconUsers from '@lucide/svelte/icons/users';
	import DomainPurchasePanel from '#lib/components/groups/DomainPurchasePanel.svelte';
	import GroupEmailCanvas from '#lib/components/groups/GroupEmailCanvas.svelte';
	import ManageActionRow from '#lib/components/groups/ManageActionRow.svelte';
	import ManageCardHeader from '#lib/components/groups/ManageCardHeader.svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import RovingTab from '#lib/components/ui/RovingTab.svelte';
	import RovingTabList from '#lib/components/ui/RovingTabList.svelte';
	import TabPanelShell from '#lib/components/ui/TabPanelShell.svelte';
	import {
		deriveDomainReturnBanner,
		filterVisibleDomainOrders,
		parseDomainReturnParams,
		stripDomainReturnQueryParams
	} from '#lib/groups/domainOrderStatus';
	import { buildMicrositeUrl, normalizeMicrositeSlug } from '#lib/microsites/host';
	import {
		EMAIL_BRAND_PRESETS,
		EMAIL_PURPOSES,
		blocksFromBodyTemplate,
		createDefaultEmailDraft,
		createPurposeBlocks,
		getCampaignReadiness,
		renderCampaignHtml,
		renderCampaignText
	} from '#lib/groups/emailEditor';

	/** @type {Record<string, any>} */
	let { data } = $props();
	/** @type {any} */
	const group = $derived(data.group ?? {});
	/** @type {any} */
	const clone = (value) => structuredClone(value);
	/** @type {any} */
	const editorGroup = $derived({
		...(data.group || {}),
		website_url: data.group?.website_url || data.defaultActionUrl
	});
	/** @type {any} */
	const createDraft = () => createDefaultEmailDraft(editorGroup, data.senderDomains || []);

	/**
	 * @param {any} campaign
	 */
	function hydrateCampaign(campaign) {
		const baseDraft = createDraft();
		const editor =
			campaign?.audience_filters?.editor && typeof campaign.audience_filters.editor === 'object'
				? clone(campaign.audience_filters.editor)
				: {};
		const editorBlocks =
			Array.isArray(editor.blocks) && editor.blocks.length ? editor.blocks : null;
		const fallbackBlocks = !editorBlocks
			? blocksFromBodyTemplate(campaign?.body_template, editorGroup.website_url)
			: [];
		return {
			...baseDraft,
			...editor,
			blocks: editorBlocks || (fallbackBlocks.length ? fallbackBlocks : baseDraft.blocks),
			campaignName: campaign?.campaign_name || editor.campaignName || 'Untitled campaign',
			subject: campaign?.subject_template || editor.subject || '',
			audienceStatuses: Array.isArray(campaign?.audience_filters?.statuses)
				? campaign.audience_filters.statuses
				: editor.audienceStatuses || ['active'],
			includeNewsletterSubscribers:
				campaign?.audience_filters?.subscribers === true ||
				editor.includeNewsletterSubscribers === true,
			senderDomainId: campaign?.audience_filters?.sender_domain_id || editor.senderDomainId || ''
		};
	}

	/**
	 * @param {any} value
	 */
	function formatDate(value) {
		if (!value) return 'Not scheduled';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return 'Invalid date';
		return new Intl.DateTimeFormat(undefined, {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		}).format(date);
	}

	/**
	 * @param {any} statuses
	 * @param {any} [includeNewsletterSubscribers]
	 */
	function countAudience(statuses, includeNewsletterSubscribers = false) {
		const selected = Array.isArray(statuses) ? statuses : [];
		const membershipCount = selected.reduce(
			(total, status) => total + Number(data.audienceSummary?.[status] || 0),
			0
		);
		return (
			membershipCount +
			(includeNewsletterSubscribers ? Number(data.audienceSummary?.newsletter || 0) : 0)
		);
	}

	/** @type {any} */
	const views = [
		{ id: 'compose', label: 'Compose', hint: 'Write and design', icon: IconMail },
		{ id: 'review', label: 'Review & send', hint: 'Check every detail', icon: IconBadgeCheck },
		{ id: 'campaigns', label: 'Campaigns', hint: 'Drafts and history', icon: IconHistory },
		{ id: 'subscribers', label: 'Subscribers', hint: 'Welcome delivery', icon: IconUsers },
		{ id: 'senders', label: 'Sender setup', hint: 'Domains and DNS', icon: IconSettings }
	];
	const viewIds = views.map((/** @type {any} */ view) => String(view.id));
	/** @type {any} */
	const audienceOptions = [
		{ id: 'active', label: 'Current members' },
		{ id: 'past_due', label: 'Members with payment issues' },
		{ id: 'cancelled', label: 'Cancelled memberships' }
	];

	/** @type {any} */
	let draft = $state(untrack(() => createDraft()));
	/** @type {any} */
	let senderDomains = $state(untrack(() => clone(data.senderDomains || [])));
	/** @type {any[]} */
	let siteDomains = $state(untrack(() => clone(data.siteDomains || [])));
	/** @type {any[]} */
	let siteDomainOrders = $state(untrack(() => clone(data.siteDomainOrders || [])));
	let domainPurchaseOpen = $state(untrack(() => Boolean(data.domainReturn?.openPurchase)));
	/** @type {{ tone: 'success' | 'warning' | 'error', message: string } | null} */
	let domainReturnBanner = $state(
		untrack(() =>
			data.domainReturn
				? deriveDomainReturnBanner({
						finalizeResult: data.domainReturn.finalizeResult,
						returnParams: data.domainReturn.returnParams,
						orders: Array.isArray(data.siteDomainOrders) ? data.siteDomainOrders : []
					})
				: null
		)
	);
	/** @type {any} */
	let emailHistory = $state(untrack(() => clone(data.emailHistory || [])));
	/** @type {any} */
	let welcomeFailures = $state(untrack(() => clone(data.welcomeFailures || [])));
	/** @type {any} */
	let activeView = $state(untrack(() => data.initialView || 'compose'));
	/** @type {any} */
	let currentCampaignId = $state('');
	/** @type {any} */
	let canvasKey = $state(0);
	/** @type {any} */
	let savedSnapshot = $state(untrack(() => JSON.stringify(draft)));
	/** @type {any} */
	let scheduleAt = $state('');
	/** @type {any} */
	let busy = $state(false);
	/** @type {any} */
	let notice = $state('');
	/** @type {any} */
	let error = $state('');
	/** @type {any} */
	let selectedSiteDomain = $state('');
	/** @type {any} */
	let senderBusy = $state(false);
	/** @type {any} */
	let verifyingSenderId = $state('');
	let verifyingSiteDomain = $state('');
	/** @type {any} */
	let senderNotice = $state('');
	/** @type {any} */
	let senderError = $state('');
	let domainOrderRecoveryBusy = $state('');
	/** @type {any} */
	let retryingWelcomeId = $state('');
	/** @type {any} */
	let welcomeNotice = $state('');
	/** @type {any} */
	let welcomeError = $state('');
	/** @type {any} */
	let senderForm = $state(
		untrack(() => ({
			from_name: data.group?.name || '',
			sender_email: '',
			is_default: (data.senderDomains || []).length === 0
		}))
	);

	/** @type {any} */
	const dirty = $derived(JSON.stringify(draft) !== savedSnapshot);
	/** @type {any} */
	const selectedAudienceCount = $derived(
		countAudience(draft.audienceStatuses, draft.includeNewsletterSubscribers)
	);
	/** @type {any} */
	const selectedSender = $derived(
		senderDomains.find((row) => row.id === draft.senderDomainId) || null
	);
	/** @type {any} */
	const verifiedSenderCount = $derived(
		senderDomains.filter((row) => row.ses_verified_for_sending === true).length
	);
	/** @type {any} */
	const previewHtml = $derived(renderCampaignHtml({ draft, group }));
	/** @type {any} */
	const readiness = $derived(
		getCampaignReadiness({
			draft,
			senderDomains,
			audienceCount: selectedAudienceCount,
			renderedHtmlLength: previewHtml.length
		})
	);
	/** @type {any} */
	const blockingIssues = $derived(readiness.filter((item) => item.blocking && !item.ready));
	/** @type {any} */
	const readyCount = $derived(readiness.filter((item) => item.ready).length);
	/** @type {any} */
	const previewText = $derived(renderCampaignText({ draft }));
	/** @type {any} */
	const registeredSiteDomains = $derived(
		Array.isArray(siteDomains)
			? siteDomains.map((row) => ({
					...row,
					label: row?.source === 'registered' ? `${row.domain} · purchased here` : row?.domain || ''
				}))
			: []
	);
	const customDomainIngressEnabled = $derived(Boolean(data.customDomainIngressEnabled));
	const includedMicrositeUrl = $derived(
		data.includedMicrositeUrl ||
			buildMicrositeUrl(
				normalizeMicrositeSlug(group.microsite_slug || group.slug || 'yourgroup')
			) ||
			'https://3fp.org'
	);
	const visibleDomainOrders = $derived(filterVisibleDomainOrders(siteDomainOrders));

	/**
	 * @param {any} path
	 * @param {any} [options]
	 */
	async function api(path, options = {}) {
		const response = await fetch(path, {
			headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
			...options
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(payload?.error || 'Request failed.');
		return payload?.data;
	}

	/**
	 * @param {any} view
	 */
	function selectView(view) {
		activeView = view;
		void replaceShallowQueryParam('view', view);
	}

	function clearMessages() {
		notice = '';
		error = '';
	}

	function campaignPayload() {
		return {
			campaign_name: draft.campaignName || `${group.name || 'Group'} campaign`,
			subject_template: draft.subject,
			body_template: previewHtml,
			audience_filters: {
				statuses: draft.audienceStatuses,
				subscribers: draft.includeNewsletterSubscribers === true,
				sender_domain_id: draft.senderDomainId || null,
				editor: { ...clone(draft), rendered_text: previewText, version: 1 }
			}
		};
	}

	async function persistCampaign() {
		const persistedSnapshot = JSON.stringify(draft);
		const payload = campaignPayload();
		if (currentCampaignId) {
			const campaign = await api(
				`/api/groups/${group.slug}/membership/emails/${currentCampaignId}`,
				{
					method: 'PUT',
					body: JSON.stringify(payload)
				}
			);
			savedSnapshot = persistedSnapshot;
			return campaign;
		}
		const campaign = await api(`/api/groups/${group.slug}/membership/emails`, {
			method: 'POST',
			body: JSON.stringify(payload)
		});
		currentCampaignId = campaign.id;
		savedSnapshot = persistedSnapshot;
		return campaign;
	}

	async function refreshHistory() {
		emailHistory = await api(`/api/groups/${group.slug}/membership/emails/history`);
	}

	async function refreshWelcomeFailures() {
		welcomeFailures = await api(`/api/groups/${group.slug}/email/subscribers/welcome-failures`);
	}

	/**
	 * @param {any} subscriber
	 */
	async function retryWelcome(subscriber) {
		welcomeNotice = '';
		welcomeError = '';
		try {
			retryingWelcomeId = subscriber.id;
			const result = await api(
				`/api/groups/${group.slug}/email/subscribers/${subscriber.id}/welcome/retry`,
				{ method: 'POST' }
			);
			await refreshWelcomeFailures();
			if (result?.status === 'sent') {
				welcomeNotice = `Welcome email sent to ${subscriber.email}.`;
			} else if (result?.status === 'failed') {
				welcomeError = result.error || `The welcome email to ${subscriber.email} still failed.`;
			} else {
				welcomeNotice = `Welcome delivery for ${subscriber.email} is already in progress or complete.`;
			}
		} catch (cause) {
			welcomeError = cause?.message || 'Unable to retry this welcome email.';
			await refreshWelcomeFailures().catch(() => {});
		} finally {
			retryingWelcomeId = '';
		}
	}

	async function refreshSenders() {
		senderDomains = await api(`/api/groups/${group.slug}/email/domains`);
		if (!draft.senderDomainId) {
			draft.senderDomainId =
				senderDomains.find((row) => row.is_default && row.ses_verified_for_sending)?.id ||
				senderDomains.find((row) => row.ses_verified_for_sending)?.id ||
				'';
		}
	}

	async function refreshSiteDomains() {
		const domainData = await api(`/api/groups/${group.slug}/domains`);
		if (Array.isArray(domainData?.domains)) {
			siteDomains = domainData.domains;
		}
		if (Array.isArray(domainData?.orders)) {
			siteDomainOrders = domainData.orders;
		}
	}

	/**
	 * @param {any} row
	 */
	function siteDomainStatusBadge(row) {
		if (row?.status === 'active') {
			return { label: 'Live', className: 'preset-tonal-success' };
		}
		if (row?.status === 'failed') {
			return { label: 'Failed', className: 'preset-tonal-error' };
		}
		if (row?.source === 'registered') {
			return { label: 'Provisioning', className: 'preset-tonal-warning' };
		}
		return { label: 'DNS needed', className: 'preset-tonal-warning' };
	}

	/**
	 * @param {any} row
	 */
	function siteDomainDnsRecords(row) {
		const domain = String(row?.domain || '')
			.trim()
			.toLowerCase();
		if (!domain || row?.status === 'active') return [];
		const items = Array.isArray(row?.verification) ? row.verification : [];
		/** @type {Array<{ type: string, name: string, value: string, reason: string }>} */
		const records = [];
		const seen = new Set();
		for (const item of items) {
			const type = String(item?.type || 'TXT')
				.trim()
				.toUpperCase();
			const rawName = String(item?.domain || item?.name || domain)
				.trim()
				.replace(/\.$/, '');
			const value = String(item?.value || '')
				.trim()
				.replace(/\.$/, '');
			const reason = String(item?.reason || '').trim();
			const key = `${type}|${rawName}|${value}`;
			if (!value || seen.has(key)) continue;
			seen.add(key);
			records.push({ type, name: rawName, value, reason });
		}
		return records;
	}

	/**
	 * @param {string} domain
	 */
	async function verifySiteDomain(domain) {
		if (!domain) return;
		senderNotice = '';
		senderError = '';
		try {
			verifyingSiteDomain = domain;
			const updated = await api(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/${encodeURIComponent(domain)}/verify`,
				{ method: 'POST' }
			);
			await Promise.allSettled([refreshSiteDomains(), refreshSenders()]);
			senderNotice =
				updated?.status === 'active'
					? `${domain} ownership verified.`
					: `Checked ${domain}. DNS propagation is still in progress.`;
		} catch (cause) {
			senderError = cause?.message || 'Unable to verify website domain.';
		} finally {
			verifyingSiteDomain = '';
		}
	}

	/**
	 * @param {any} result
	 */
	async function handleDomainOrderUpdated(result) {
		if (result?.order) {
			siteDomainOrders = [
				result.order,
				...siteDomainOrders.filter((item) => item?.id !== result.order.id)
			];
			const nextBanner = deriveDomainReturnBanner({
				finalizeResult: result,
				orders: siteDomainOrders
			});
			if (nextBanner) {
				domainReturnBanner = nextBanner;
			}
		}
		await Promise.allSettled([refreshSiteDomains(), refreshSenders()]);
	}

	/**
	 * @param {any} orderItem
	 * @param {'retry' | 'refund'} action
	 */
	async function recoverSiteDomainOrder(orderItem, action) {
		if (!orderItem?.id) return;
		if (
			action === 'refund' &&
			!confirm(
				`Check registrar status for ${orderItem.domain} and refund the payment if the domain was not purchased?`
			)
		) {
			return;
		}
		senderNotice = '';
		senderError = '';
		try {
			domainOrderRecoveryBusy = `${orderItem.id}:${action}`;
			const response = await fetch(
				`/api/groups/${encodeURIComponent(group.slug)}/domains/orders/${encodeURIComponent(orderItem.id)}/recover`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action })
				}
			);
			const payload = await response.json().catch(() => ({}));
			const result = payload?.data || null;
			if (result?.order) {
				siteDomainOrders = [
					result.order,
					...siteDomainOrders.filter((item) => item?.id !== result.order.id)
				];
			}
			await Promise.allSettled([refreshSiteDomains(), refreshSenders()]);
			if (result) {
				const nextBanner = deriveDomainReturnBanner({
					finalizeResult: result,
					orders: siteDomainOrders
				});
				if (nextBanner) {
					domainReturnBanner = nextBanner;
				}
			}
			if (!response.ok) {
				throw new Error(payload?.error || result?.error || 'Unable to recover domain order.');
			}
		} catch (cause) {
			senderError = cause?.message || 'Unable to recover domain order.';
		} finally {
			domainOrderRecoveryBusy = '';
		}
	}

	async function reconcileEmailDomainReturn() {
		if (typeof window === 'undefined') return;
		const returnParams = parseDomainReturnParams(window.location.href);
		const shouldHandleReturn =
			returnParams.hasDomainReturn || Boolean(data.domainReturn?.openPurchase);
		if (!shouldHandleReturn) return;

		activeView = 'senders';
		domainPurchaseOpen = true;

		/** @type {any} */
		let finalizeResult = data.domainReturn?.finalizeResult || null;
		if (returnParams.paymentIntentId && !data.domainReturn?.reconciled) {
			try {
				finalizeResult = await api(`/api/groups/${group.slug}/domains/finalize-payment-intent`, {
					method: 'POST',
					body: JSON.stringify({ payment_intent_id: returnParams.paymentIntentId })
				});
			} catch (cause) {
				finalizeResult = {
					ok: false,
					reason: 'reconcile_error',
					error: cause?.message || 'Unable to verify domain payment.'
				};
			}
		}

		await Promise.allSettled([refreshSiteDomains(), refreshSenders()]);

		const nextBanner = deriveDomainReturnBanner({
			finalizeResult,
			returnParams: returnParams.hasDomainReturn
				? returnParams
				: data.domainReturn?.returnParams || null,
			orders: siteDomainOrders
		});
		if (nextBanner) {
			domainReturnBanner = nextBanner;
		}
		if (returnParams.hasDomainReturn) {
			const cleanUrl = stripDomainReturnQueryParams(window.location.href, { view: 'senders' });
			void replaceShallowState(cleanUrl);
		}
	}

	async function saveDraft() {
		clearMessages();
		const contentIssue = readiness.find(
			(item) => ['subject', 'content'].includes(item.key) && !item.ready
		);
		if (contentIssue) {
			error = contentIssue.label;
			return;
		}
		try {
			busy = true;
			await persistCampaign();
			await refreshHistory();
			notice = 'Draft saved.';
		} catch (cause) {
			error = cause?.message || 'Unable to save this draft.';
		} finally {
			busy = false;
		}
	}

	async function sendNow() {
		clearMessages();
		if (blockingIssues.length) {
			error = `Fix these before sending: ${blockingIssues.map((item) => item.label).join('; ')}.`;
			selectView('review');
			return;
		}
		if (
			!confirm(
				`Send this email to ${selectedAudienceCount.toLocaleString()} people now? This cannot be undone.`
			)
		)
			return;
		try {
			busy = true;
			const campaign = await persistCampaign();
			const result = await api(
				`/api/groups/${group.slug}/membership/emails/${campaign.id}/send-now`,
				{ method: 'POST' }
			);
			await refreshHistory();
			startNewDraft(false);
			selectView('campaigns');
			notice = `Email sent to ${Number(result?.sent_count || 0).toLocaleString()} people.`;
		} catch (cause) {
			error = cause?.message || 'Unable to send this email.';
		} finally {
			busy = false;
		}
	}

	async function scheduleSend() {
		clearMessages();
		const scheduledDate = new Date(scheduleAt);
		if (
			!scheduleAt ||
			Number.isNaN(scheduledDate.getTime()) ||
			scheduledDate.getTime() <= Date.now() + 30_000
		) {
			error = 'Choose a send time at least 30 seconds in the future.';
			return;
		}
		if (blockingIssues.length) {
			error = `Fix these before scheduling: ${blockingIssues.map((item) => item.label).join('; ')}.`;
			return;
		}
		if (!confirm(`Schedule this email for ${formatDate(scheduledDate.toISOString())}?`)) return;
		try {
			busy = true;
			const campaign = await persistCampaign();
			await api(`/api/groups/${group.slug}/membership/emails/${campaign.id}/schedule`, {
				method: 'POST',
				body: JSON.stringify({ scheduled_at: scheduledDate.toISOString() })
			});
			await refreshHistory();
			startNewDraft(false);
			selectView('campaigns');
			notice = `Email scheduled for ${formatDate(scheduledDate.toISOString())}.`;
		} catch (cause) {
			error = cause?.message || 'Unable to schedule this email.';
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {any} [confirmDiscard]
	 */
	function startNewDraft(confirmDiscard = true) {
		if (confirmDiscard && dirty && !confirm('Discard the current unsaved draft?')) return;
		draft = createDraft();
		currentCampaignId = '';
		canvasKey += 1;
		savedSnapshot = JSON.stringify(draft);
		scheduleAt = '';
		clearMessages();
		selectView('compose');
	}

	/**
	 * @param {any} campaign
	 */
	function loadCampaign(campaign) {
		if (dirty && !confirm('Discard the current unsaved changes?')) return;
		draft = hydrateCampaign(campaign);
		currentCampaignId = campaign.status === 'draft' ? campaign.id : '';
		canvasKey += 1;
		savedSnapshot = campaign.status === 'draft' ? JSON.stringify(draft) : '';
		clearMessages();
		selectView('compose');
	}

	/**
	 * @param {any} campaign
	 */
	function duplicateCampaign(campaign) {
		if (dirty && !confirm('Discard the current unsaved changes?')) return;
		draft = {
			...hydrateCampaign(campaign),
			campaignName: `${campaign.campaign_name || 'Campaign'} copy`
		};
		currentCampaignId = '';
		canvasKey += 1;
		savedSnapshot = '';
		clearMessages();
		selectView('compose');
	}

	/**
	 * @param {any} campaign
	 */
	async function unscheduleCampaign(campaign) {
		if (!campaign?.id) return;
		if (!confirm('Return this scheduled email to draft so you can edit or reschedule it?')) return;
		clearMessages();
		try {
			busy = true;
			const updated = await api(
				`/api/groups/${group.slug}/membership/emails/${campaign.id}/unschedule`,
				{ method: 'POST' }
			);
			await refreshHistory();
			if (updated?.status === 'draft' && !dirty) {
				loadCampaign(updated);
			}
			notice = 'Scheduled email returned to draft.';
		} catch (cause) {
			error = cause?.message || 'Unable to unschedule this email.';
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {any} campaign
	 */
	async function cancelCampaign(campaign) {
		if (!campaign?.id) return;
		if (!confirm('Cancel this scheduled email? You can still duplicate it later if needed.'))
			return;
		clearMessages();
		try {
			busy = true;
			await api(`/api/groups/${group.slug}/membership/emails/${campaign.id}/cancel`, {
				method: 'POST'
			});
			await refreshHistory();
			notice = 'Scheduled email cancelled.';
		} catch (cause) {
			error = cause?.message || 'Unable to cancel this email.';
		} finally {
			busy = false;
		}
	}

	/**
	 * @param {any} purposeId
	 */
	function applyPurpose(purposeId) {
		if (purposeId === draft.purpose) return;
		if (draft.blocks.length && !confirm('Replace the current message layout with this starter?'))
			return;
		const purpose = EMAIL_PURPOSES.find((item) => item.id === purposeId);
		draft.purpose = purposeId;
		draft.blocks = createPurposeBlocks(purposeId, editorGroup);
		draft.campaignName = `${group.name || 'Group'} ${purpose?.label || 'campaign'}`;
		canvasKey += 1;
	}

	/**
	 * @param {any} preset
	 */
	function applyBrand(preset) {
		draft.brandPresetId = preset.id;
		draft.brand = { ...preset };
	}

	/**
	 * @param {any} status
	 * @param {any} checked
	 */
	function toggleAudience(status, checked) {
		draft.audienceStatuses = checked
			? [...new Set([...draft.audienceStatuses, status])]
			: draft.audienceStatuses.filter((candidate) => candidate !== status);
	}

	function applySelectedSiteDomain() {
		if (!selectedSiteDomain) return;
		const current = String(senderForm.sender_email || '').trim();
		const local = current.includes('@')
			? current.slice(0, current.lastIndexOf('@'))
			: current || 'hello';
		senderForm.sender_email = `${local}@${selectedSiteDomain}`;
	}

	function senderPayload() {
		const email = String(senderForm.sender_email || '')
			.trim()
			.toLowerCase();
		const at = email.lastIndexOf('@');
		if (at <= 0 || at === email.length - 1)
			throw new Error('Enter a complete sender email address.');
		return {
			domain: email.slice(at + 1),
			from_name: senderForm.from_name,
			from_local_part: email.slice(0, at),
			reply_to_email: email,
			is_default: senderForm.is_default
		};
	}

	async function saveSender() {
		senderNotice = '';
		senderError = '';
		try {
			senderBusy = true;
			await api(`/api/groups/${group.slug}/email/domains`, {
				method: 'POST',
				body: JSON.stringify(senderPayload())
			});
			await refreshSenders();
			senderForm = { from_name: group.name || '', sender_email: '', is_default: false };
			senderNotice = 'Sender added. Complete any DNS steps below, then verify it.';
		} catch (cause) {
			senderError = cause?.message || 'Unable to add this sender.';
		} finally {
			senderBusy = false;
		}
	}

	/**
	 * @param {any} senderId
	 */
	async function verifySender(senderId) {
		senderNotice = '';
		senderError = '';
		try {
			verifyingSenderId = senderId;
			await api(`/api/groups/${group.slug}/email/domains/${senderId}/verify`, { method: 'POST' });
			await refreshSenders();
			senderNotice = 'Sender verification refreshed.';
		} catch (cause) {
			senderError = cause?.message || 'Unable to verify this sender.';
		} finally {
			verifyingSenderId = '';
		}
	}

	beforeNavigate((navigation) => {
		guardUnsavedNavigation(navigation, {
			shouldWarn: dirty && !busy,
			message: 'Leave without saving your email draft?'
		});
	});

	onMount(() => {
		const urlObj = new URL(window.location.href);
		const requestedView = urlObj.searchParams.get('view');
		const returnParams = parseDomainReturnParams(urlObj);
		if (views.some((view) => view.id === requestedView)) {
			activeView = requestedView;
		} else if (returnParams.hasDomainReturn || data.domainReturn?.openPurchase) {
			activeView = 'senders';
		}
		void reconcileEmailDomainReturn();
		/** @type {any} */
		const warn = (event) => {
			if (!dirty || busy) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});
</script>

<svelte:head><title>Newsletter Studio | {group.name}</title></svelte:head>

<div class="mx-auto grid max-w-[1600px] gap-4 pb-10">
	<header class="card preset-tonal-surface p-4 sm:p-5">
		<ManageCardHeader
			as="h1"
			title="Newsletter Studio"
			titleClass="h2"
			eyebrow="Communications · Email"
			subtitle="Write, design, review, and send without leaving one calm workspace."
			align="start"
		>
			{#snippet iconSlot()}
				<span class="card preset-tonal-primary shrink-0 p-2.5"><IconMail class="h-6 w-6" /></span>
			{/snippet}
			{#snippet badges()}
				{#if dirty}<span class="badge preset-tonal-warning">Unsaved</span>{:else}<span
						class="badge preset-tonal-success"><IconCheck class="h-3 w-3" /> Saved</span
					>{/if}
			{/snippet}
			{#snippet actions()}
				<button
					class="btn preset-tonal-surface"
					type="button"
					onclick={() => startNewDraft()}
					disabled={busy}>New email</button
				>
				<button class="btn preset-tonal-primary" type="button" onclick={saveDraft} disabled={busy}
					><IconSave class="h-4 w-4" /> Save draft</button
				>
				<button
					class="btn preset-filled-primary-500"
					type="button"
					onclick={() => selectView('review')}><IconBadgeCheck class="h-4 w-4" /> Review</button
				>
			{/snippet}
		</ManageCardHeader>
	</header>

	{#if notice}<div class="card preset-tonal-success flex items-center gap-2 p-3" role="status">
			<IconCheck class="h-4 w-4 shrink-0" />
			{notice}
		</div>{/if}
	{#if error}<div class="card preset-tonal-error flex items-center gap-2 p-3" role="alert">
			<IconCircleAlert class="h-4 w-4 shrink-0" />
			{error}
		</div>{/if}

	<nav class="card preset-outlined-surface-200-800 p-1.5" aria-label="Newsletter workspace">
		<RovingTabList
			ariaLabel="Newsletter workspace views"
			value={activeView}
			values={viewIds}
			onSelect={selectView}
			class="grid grid-cols-2 gap-1 sm:grid-cols-5"
		>
			{#each views as view}
				{@const ViewIcon = view.icon}
				<RovingTab
					class="btn btn-sm min-h-12 min-w-0 justify-center px-2 sm:px-3 {activeView === view.id
						? 'preset-filled-primary-500'
						: 'preset-tonal-surface'}"
					id={`email-view-${view.id}`}
					panelId={`email-panel-${view.id}`}
					value={view.id}
					title={view.hint}
					><ViewIcon class="h-4 w-4 shrink-0" />
					<span class="truncate">{view.label}</span></RovingTab
				>
			{/each}
		</RovingTabList>
	</nav>

	<TabPanelShell
		class="grid gap-4"
		panelId="email-panel-compose"
		tabId="email-view-compose"
		active={activeView === 'compose'}
	>
		{#if verifiedSenderCount === 0}
			<div class="card preset-tonal-warning p-4">
				<ManageCardHeader
					as="div"
					title="One setup step before you can send"
					titleClass="font-semibold"
					subtitle="Design your email now, then verify a sender address when you are ready."
				>
					{#snippet actions()}
						<button
							class="btn preset-filled-warning-500"
							type="button"
							onclick={() => selectView('senders')}
							><IconSettings class="h-4 w-4" /> Set up sender</button
						>
					{/snippet}
				</ManageCardHeader>
			</div>
		{/if}

		<div class="card preset-tonal-surface grid gap-5 p-4 sm:p-5">
			<div>
				<p class="h4">Start with the job</p>
				<p class="text-sm opacity-65">Pick the closest goal. You can change every word.</p>
			</div>
			<div class="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
				{#each EMAIL_PURPOSES as purpose}
					<button
						class="card cursor-pointer p-3 text-left {draft.purpose === purpose.id
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface hover:preset-tonal-primary'}"
						type="button"
						aria-pressed={draft.purpose === purpose.id}
						onclick={() => applyPurpose(purpose.id)}
					>
						<span class="block font-semibold">{purpose.label}</span><span
							class="mt-1 block text-xs opacity-65">{purpose.description}</span
						>
					</button>
				{/each}
			</div>

			<div class="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
				<div class="grid gap-3 sm:grid-cols-2">
					<label class="label sm:col-span-2"
						><span>Subject line <span class="opacity-50">{draft.subject.length}/300</span></span
						><input
							class="input"
							bind:value={draft.subject}
							maxlength="300"
							placeholder="A useful reason to open"
						/></label
					>
					<label class="label"
						><span>Campaign name</span><input
							class="input"
							bind:value={draft.campaignName}
							maxlength="120"
						/></label
					>
					<label class="label"
						><span>Inbox preview</span><input
							class="input"
							bind:value={draft.preheader}
							maxlength="180"
							placeholder="Complete the thought"
						/></label
					>
				</div>
				<div class="grid gap-3">
					<div>
						<p class="text-sm font-semibold">Send to</p>
						<ManageActionRow class="mt-2">
							{#each audienceOptions as option}
								<label
									class="btn btn-sm cursor-pointer {draft.audienceStatuses.includes(option.id)
										? 'preset-filled-primary-500'
										: 'preset-tonal-surface'}"
								>
									<input
										class="sr-only"
										type="checkbox"
										checked={draft.audienceStatuses.includes(option.id)}
										onchange={(event) => toggleAudience(option.id, event.currentTarget.checked)}
									/>
									{option.label} · {data.audienceSummary?.[option.id] || 0}
								</label>
							{/each}
							<label
								class="btn btn-sm cursor-pointer {draft.includeNewsletterSubscribers
									? 'preset-filled-primary-500'
									: 'preset-tonal-surface'}"
							>
								<input
									class="sr-only"
									type="checkbox"
									bind:checked={draft.includeNewsletterSubscribers}
								/>
								Newsletter subscribers · {data.audienceSummary?.newsletter || 0}
							</label>
						</ManageActionRow>
						<p class="mt-2 text-xs opacity-60">
							{selectedAudienceCount.toLocaleString()} selected · maximum 2,000 per campaign · people
							on more than one list receive one email
						</p>
					</div>
					<label class="label"
						><span>From</span><select class="select" bind:value={draft.senderDomainId}
							><option value="">Choose a verified sender</option
							>{#each senderDomains.filter((row) => row.ses_verified_for_sending) as sender}<option
									value={sender.id}
									>{sender.formatted_from_address || sender.from_email_address}</option
								>{/each}</select
						></label
					>
				</div>
			</div>

			<div class="preset-divider-top pt-4">
				<div class="mb-3 flex items-center gap-2">
					<IconPalette class="h-4 w-4" />
					<p class="text-sm font-semibold">Email colors</p>
				</div>
				<div class="flex flex-wrap gap-2">
					{#each EMAIL_BRAND_PRESETS as preset}
						<button
							class="btn btn-sm {draft.brandPresetId === preset.id
								? 'preset-filled-primary-500'
								: 'preset-tonal-surface'}"
							type="button"
							aria-pressed={draft.brandPresetId === preset.id}
							onclick={() => applyBrand(preset)}
						>
							<span class="h-3 w-3 rounded-full" style:background={preset.primaryColor}
							></span>{preset.label}
						</button>
					{/each}
				</div>
			</div>
		</div>

		<div class="card preset-outlined-surface-200-800 overflow-hidden">
			{#key canvasKey}<GroupEmailCanvas
					blocks={draft.blocks}
					brand={draft.brand}
					groupName={group.name}
					defaultActionUrl={editorGroup.website_url}
					onchange={(blocks) => (draft.blocks = blocks)}
				/>{/key}
		</div>
		<div class="card preset-tonal-surface sticky bottom-3 z-20 p-3 shadow-xl">
			<ManageActionRow>
				{#snippet lead()}
					<p class="m-0 text-sm font-semibold">
						{dirty ? 'Unsaved changes' : currentCampaignId ? 'Draft saved' : 'New email'}
					</p>
					<p class="m-0 text-xs opacity-60">
						{draft.blocks.length} blocks · {selectedAudienceCount.toLocaleString()} recipients
					</p>
				{/snippet}
				<button class="btn preset-tonal-primary" type="button" onclick={saveDraft} disabled={busy}
					><IconSave class="h-4 w-4" /> Save</button
				>
				<button
					class="btn preset-filled-primary-500"
					type="button"
					onclick={() => selectView('review')}><IconBadgeCheck class="h-4 w-4" /> Review</button
				>
			</ManageActionRow>
		</div>
	</TabPanelShell>

	<TabPanelShell
		class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]"
		panelId="email-panel-review"
		tabId="email-view-review"
		active={activeView === 'review'}
	>
		<div class="card preset-tonal-surface overflow-hidden">
			<div class="preset-divider-bottom grid gap-1 p-4">
				<p class="text-xs opacity-60">
					From: {selectedSender?.formatted_from_address ||
						selectedSender?.from_email_address ||
						'Choose a sender'}
				</p>
				<p class="font-semibold">{draft.subject || 'Your subject line'}</p>
				<p class="text-sm opacity-60">
					{draft.preheader || 'Your inbox preview will appear here.'}
				</p>
			</div>
			<iframe class="min-h-[48rem] w-full" title="Email preview" sandbox="" srcdoc={previewHtml}
			></iframe>
		</div>
		<LandmarkAside class="grid content-start gap-4" ariaLabelledby="email-send-review-title">
			<div class="card preset-tonal-surface p-4">
				<ManageCardHeader
					as="div"
					titleId="email-send-review-title"
					title="Send review"
					titleClass="font-semibold"
					subtitle="Only real blockers stop a send."
					class="mb-4"
				>
					{#snippet actions()}
						<span
							class="badge {blockingIssues.length
								? 'preset-tonal-warning'
								: 'preset-tonal-success'}">{readyCount}/{readiness.length}</span
						>
					{/snippet}
				</ManageCardHeader>
				<div class="grid gap-2">
					{#each readiness as check}<div
							class="{check.ready
								? 'preset-tonal-success'
								: check.blocking
									? 'preset-tonal-error'
									: 'preset-tonal-warning'} flex items-start gap-2 p-3 text-sm"
						>
							{#if check.ready}<IconCheck class="mt-0.5 h-4 w-4 shrink-0" />{:else}<IconCircleAlert
									class="mt-0.5 h-4 w-4 shrink-0"
								/>{/if}<span>{check.label}</span>
						</div>{/each}
				</div>
			</div>
			<div class="card preset-tonal-primary grid gap-3 p-4">
				<div>
					<p class="font-semibold">Send later</p>
					<p class="text-xs opacity-65">Times use this device’s timezone.</p>
				</div>
				<label class="label">
					<span>Send date and time</span>
					<input class="input" type="datetime-local" bind:value={scheduleAt} />
				</label>
				<button
					class="btn preset-filled-primary-500"
					type="button"
					onclick={scheduleSend}
					disabled={busy || blockingIssues.length > 0}
					><IconCalendarClock class="h-4 w-4" /> Schedule email</button
				>
			</div>
			<button
				class="btn preset-filled-primary-500 min-h-12"
				type="button"
				onclick={sendNow}
				disabled={busy || blockingIssues.length > 0}
				><IconSend class="h-4 w-4" /> Send now to {selectedAudienceCount.toLocaleString()}</button
			>
			<button class="btn preset-tonal-surface" type="button" onclick={() => selectView('compose')}
				>Back to design</button
			>
		</LandmarkAside>
	</TabPanelShell>

	<TabPanelShell
		class="grid gap-4"
		panelId="email-panel-campaigns"
		tabId="email-view-campaigns"
		active={activeView === 'campaigns'}
	>
		<div class="card preset-tonal-surface p-4">
			<ManageCardHeader
				title="Campaign library"
				titleClass="h4"
				subtitle="Drafts can be reopened. Sent or scheduled emails are duplicated before editing."
			>
				{#snippet actions()}
					<button class="btn preset-tonal-surface" type="button" onclick={refreshHistory}
						><IconRefresh class="h-4 w-4" /> Refresh</button
					><button
						class="btn preset-filled-primary-500"
						type="button"
						onclick={() => startNewDraft()}><IconMail class="h-4 w-4" /> New email</button
					>
				{/snippet}
			</ManageCardHeader>
		</div>
		{#if emailHistory.length === 0}<div
				class="card preset-tonal-surface grid min-h-64 place-items-center p-8 text-center"
			>
				<div>
					<IconClock class="mx-auto h-8 w-8 opacity-50" />
					<p class="mt-3 font-semibold">No campaigns yet</p>
					<p class="text-sm opacity-60">Your first saved draft will appear here.</p>
				</div>
			</div>{:else}<div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
				{#each emailHistory as campaign}<article
						class="card preset-tonal-surface grid content-start gap-4 p-4"
					>
						<ManageCardHeader
							as="div"
							title={campaign.campaign_name || campaign.subject_template}
							titleClass="font-semibold"
							align="start"
						>
							{#snippet badges()}
								<span
									class="badge {campaign.status === 'sent'
										? 'preset-tonal-success'
										: campaign.status === 'failed' || campaign.status === 'partially_failed'
											? 'preset-tonal-error'
											: campaign.status === 'scheduled'
												? 'preset-tonal-warning'
												: 'preset-tonal-surface'}">{campaign.status.replace('_', ' ')}</span
								>
							{/snippet}
							<p class="m-0 mt-1 line-clamp-2 text-sm opacity-65">{campaign.subject_template}</p>
						</ManageCardHeader>
						<div class="grid grid-cols-2 gap-2 text-xs opacity-65">
							<span>Created {formatDate(campaign.created_at)}</span><span
								>{campaign.sent_count || 0} sent</span
							>{#if campaign.scheduled_at}<span class="col-span-2"
									>Scheduled {formatDate(campaign.scheduled_at)}</span
								>{/if}
						</div>
						<ManageActionRow>
							{#if campaign.status === 'draft'}<button
									class="btn btn-sm preset-filled-primary-500 grow basis-auto"
									type="button"
									onclick={() => loadCampaign(campaign)}>Continue editing</button
								>{/if}{#if campaign.status === 'scheduled'}<button
									class="btn btn-sm preset-tonal-primary grow basis-auto"
									type="button"
									disabled={busy}
									onclick={() => unscheduleCampaign(campaign)}>Unschedule</button
								><button
									class="btn btn-sm preset-tonal-error grow basis-auto"
									type="button"
									disabled={busy}
									onclick={() => cancelCampaign(campaign)}>Cancel</button
								>{/if}<button
								class="btn btn-sm preset-tonal-surface grow basis-auto"
								type="button"
								onclick={() => duplicateCampaign(campaign)}
								><IconCopy class="h-4 w-4" /> Duplicate</button
							>
						</ManageActionRow>
					</article>{/each}
			</div>{/if}
	</TabPanelShell>

	<TabPanelShell
		class="grid gap-4"
		panelId="email-panel-subscribers"
		tabId="email-view-subscribers"
		active={activeView === 'subscribers'}
	>
		<div class="card preset-tonal-surface grid gap-3 p-4 sm:p-5">
			<ManageCardHeader
				title="Subscriber welcome delivery"
				titleClass="h4"
				subtitle="Failed welcomes stay here without blocking signup. Retrying only sends to subscribers who are still opted in, and a successful retry is marked sent."
				align="start"
			>
				{#snippet actions()}
					<button class="btn preset-tonal-surface" type="button" onclick={refreshWelcomeFailures}>
						<IconRefresh class="h-4 w-4" /> Refresh
					</button>
				{/snippet}
			</ManageCardHeader>
			{#if welcomeNotice}<div class="preset-tonal-success p-3 text-sm" role="status">
					{welcomeNotice}
				</div>{/if}
			{#if welcomeError}<div class="preset-tonal-error p-3 text-sm" role="alert">
					{welcomeError}
				</div>{/if}
		</div>

		{#if welcomeFailures.length === 0}
			<div class="card preset-tonal-surface grid min-h-48 place-items-center p-8 text-center">
				<div>
					<IconCheck class="mx-auto h-8 w-8 opacity-50" />
					<p class="mt-3 font-semibold">No welcome deliveries need attention</p>
					<p class="text-sm opacity-60">
						New subscriber welcomes will appear here if delivery fails.
					</p>
				</div>
			</div>
		{:else}
			<div class="grid gap-3 md:grid-cols-2">
				{#each welcomeFailures as subscriber}
					<article class="card preset-tonal-surface grid gap-3 p-4">
						<ManageCardHeader
							as="div"
							title={subscriber.email}
							titleClass="font-semibold"
							align="start"
						>
							{#snippet badges()}
								<span
									class="badge {subscriber.welcome_email_status === 'sending'
										? 'preset-tonal-warning'
										: 'preset-tonal-error'}"
									>{subscriber.welcome_email_status === 'sending' ? 'sending' : 'failed'}</span
								>
							{/snippet}
							{#if subscriber.first_name}<p class="m-0 mt-0.5 text-sm opacity-65">
									{subscriber.first_name}
								</p>{/if}
						</ManageCardHeader>
						<div class="grid gap-1 text-xs opacity-65">
							<span>Attempts: {subscriber.welcome_email_attempts || 0}</span>
							<span>Last attempt: {formatDate(subscriber.welcome_email_last_attempt_at)}</span>
						</div>
						{#if subscriber.welcome_email_error}
							<p class="text-error-600-300 text-sm">{subscriber.welcome_email_error}</p>
						{/if}
						<ManageActionRow>
							<button
								class="btn preset-filled-primary-500 w-full sm:w-auto"
								type="button"
								onclick={() => retryWelcome(subscriber)}
								disabled={retryingWelcomeId === subscriber.id}
							>
								<IconRefresh class="h-4 w-4" />
								{retryingWelcomeId === subscriber.id ? 'Retrying…' : 'Retry welcome'}
							</button>
						</ManageActionRow>
					</article>
				{/each}
			</div>
		{/if}
	</TabPanelShell>

	<TabPanelShell
		class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,0.7fr)]"
		panelId="email-panel-senders"
		tabId="email-view-senders"
		active={activeView === 'senders'}
	>
		<div class="grid content-start gap-4">
			{#snippet dnsRecordCopyControl(
				/** @type {string} */ recordType,
				/** @type {string} */ recordName,
				/** @type {string} */ recordValue
			)}
				<ManageActionRow>
					<CopyStatusButton
						class="btn btn-sm preset-tonal-surface w-full sm:w-auto"
						value={recordName}
						label="Copy name"
						copiedLabel="Copied name"
						ariaLabel={`Copy name for ${recordType} DNS record ${recordName}`}
						successMessage={`Copied ${recordType} DNS hostname ${recordName}.`}
						errorMessage="Unable to copy that DNS hostname."
						onError={() => (senderError = 'Unable to copy that DNS hostname.')}
					/>
					<CopyStatusButton
						class="btn btn-sm preset-tonal-surface w-full sm:w-auto"
						value={recordValue}
						label="Copy value"
						copiedLabel="Copied value"
						ariaLabel={`Copy value for ${recordType} DNS record ${recordName}`}
						successMessage={`Copied ${recordType} DNS value for ${recordName}.`}
						errorMessage="Unable to copy that DNS value."
						onError={() => (senderError = 'Unable to copy that DNS value.')}
					/>
				</ManageActionRow>
			{/snippet}
			<div class="card preset-tonal-surface grid gap-4 p-4 sm:p-5">
				<div>
					<h2 class="h4">Add a sending address</h2>
					<p class="text-sm opacity-65">
						Use an inbox your members recognize. We’ll translate the technical DNS status into clear
						steps.
					</p>
				</div>
				{#if senderNotice}<div class="preset-tonal-success p-3 text-sm" role="status">
						{senderNotice}
					</div>{/if}{#if senderError}<div class="preset-tonal-error p-3 text-sm" role="alert">
						{senderError}
					</div>{/if}{#if registeredSiteDomains.length}
					<section aria-label="Website domains" class="grid gap-2.5">
						<p class="m-0 text-xs font-bold tracking-[0.18em] uppercase opacity-70">
							Website domains
						</p>
						<div class="grid gap-2.5">
							{#each registeredSiteDomains as siteDomain (siteDomain.domain)}
								{@const siteBadge = siteDomainStatusBadge(siteDomain)}
								{@const siteRecords = siteDomainDnsRecords(siteDomain)}
								<article
									data-testid="email-site-domain-card"
									class="card preset-tonal-surface grid gap-2.5 p-3.5"
								>
									<ManageCardHeader
										as="div"
										title={siteDomain.domain}
										titleClass="font-semibold"
										align="start"
									>
										{#snippet badges()}
											<span class="badge {siteBadge.className}">{siteBadge.label}</span>
											{#if siteDomain.source === 'registered' && siteDomain.auto_renew}
												<span class="badge preset-tonal-surface">Auto-renew</span>
											{/if}
										{/snippet}
										<p class="m-0 mt-1 text-xs opacity-60">
											{siteDomain.source === 'registered' ? 'Purchased here' : 'Connected domain'}
										</p>
										{#snippet actions()}
											{#if siteDomain.status !== 'active'}
												<button
													class="btn btn-sm preset-tonal-surface"
													type="button"
													onclick={() => void verifySiteDomain(siteDomain.domain)}
													disabled={verifyingSiteDomain === siteDomain.domain}
												>
													<IconRefresh
														class="h-4 w-4 {verifyingSiteDomain === siteDomain.domain
															? 'motion-safe:animate-spin'
															: ''}"
													/>
													Verify
												</button>
											{/if}
										{/snippet}
									</ManageCardHeader>
									{#if siteDomain.last_error}
										<div class="preset-tonal-error p-2.5 text-xs" role="alert">
											{siteDomain.last_error}
										</div>
									{/if}
									{#if siteRecords.length}
										<details class="card preset-tonal-warning">
											<summary class="cursor-pointer p-3 text-xs font-semibold">
												DNS steps ({siteRecords.length})
											</summary>
											<div class="grid gap-2 px-3 pb-3">
												{#each siteRecords as record}
													<div
														class="card preset-tonal-surface grid gap-2 p-3 text-xs sm:grid-cols-[5rem_minmax(0,1fr)_auto] sm:items-start"
													>
														<span class="font-mono font-bold">{record.type}</span>
														<div class="grid min-w-0 gap-1">
															<p class="font-mono break-all">{record.name}</p>
															<p class="font-mono break-all opacity-60">{record.value}</p>
														</div>
														{@render dnsRecordCopyControl(record.type, record.name, record.value)}
													</div>
												{/each}
											</div>
										</details>
									{/if}
								</article>
							{/each}
						</div>
					</section>
					<ManageActionRow>
						{#snippet lead()}
							<select class="select" bind:value={selectedSiteDomain}
								><option value="">Use a website domain…</option
								>{#each registeredSiteDomains as domain}<option value={domain.domain}
										>{domain.label}</option
									>{/each}</select
							>
						{/snippet}
						<button
							class="btn preset-tonal-primary"
							type="button"
							disabled={!selectedSiteDomain}
							onclick={applySelectedSiteDomain}>Use</button
						>
					</ManageActionRow>{/if}
				<div class="grid gap-3 sm:grid-cols-2">
					<label class="label"
						><span>From name</span><input
							class="input"
							bind:value={senderForm.from_name}
							placeholder={group.name}
						/></label
					><label class="label"
						><span>From and reply-to email</span><input
							class="input"
							type="email"
							bind:value={senderForm.sender_email}
							placeholder="organizers@yourgroup.org"
						/></label
					>
				</div>
				<ManageActionRow>
					{#snippet lead()}
						<label class="flex cursor-pointer items-center gap-2 text-sm"
							><input class="checkbox" type="checkbox" bind:checked={senderForm.is_default} /> Make default
							sender</label
						>
					{/snippet}
					<button
						class="btn preset-filled-primary-500"
						type="button"
						onclick={saveSender}
						disabled={senderBusy}><IconGlobe class="h-4 w-4" /> Add sender</button
					>
				</ManageActionRow>
			</div>
			<div class="grid gap-3">
				{#each senderDomains as sender}<article class="card preset-tonal-surface grid gap-3 p-4">
						<ManageCardHeader
							as="div"
							title={sender.formatted_from_address || sender.from_email_address || sender.domain}
							titleClass="font-semibold"
							align="start"
						>
							{#snippet badges()}
								{#if sender.is_default}<span class="badge preset-tonal-surface">Default</span
									>{/if}<span
									class="badge {sender.ses_verified_for_sending
										? 'preset-tonal-success'
										: 'preset-tonal-warning'}"
									>{sender.ses_verified_for_sending ? 'Ready to send' : 'Needs verification'}</span
								>
							{/snippet}
							<p class="m-0 mt-1 text-xs opacity-60">
								DKIM: {sender.ses_dkim_status || 'pending'} · MAIL FROM: {sender.ses_mail_from_status ||
									'pending'}
							</p>
							{#snippet actions()}
								<button
									class="btn btn-sm preset-tonal-surface"
									type="button"
									onclick={() => verifySender(sender.id)}
									disabled={verifyingSenderId === sender.id}
									><IconRefresh
										class="h-4 w-4 {verifyingSenderId === sender.id ? 'animate-spin' : ''}"
									/> Verify</button
								>
							{/snippet}
						</ManageCardHeader>
						{#if sender.dns_records?.length}<details class="card preset-tonal-warning">
								<summary class="cursor-pointer p-3 text-sm font-semibold"
									>DNS steps ({sender.dns_records.length})</summary
								>
								<div class="grid gap-2 px-3 pb-3">
									{#each sender.dns_records as record}<div
											class="card preset-tonal-surface grid gap-2 p-3 text-xs sm:grid-cols-[5rem_minmax(0,1fr)_auto] sm:items-start"
										>
											<span class="font-mono font-bold">{record.type}</span>
											<div class="grid min-w-0 gap-1">
												<p class="font-mono break-all">{record.name}</p>
												<p class="font-mono break-all opacity-60">{record.value}</p>
											</div>
											{@render dnsRecordCopyControl(record.type, record.name, record.value)}
										</div>{/each}
								</div>
							</details>{/if}
					</article>{/each}
			</div>
		</div>
		<LandmarkAside class="grid content-start gap-4" ariaLabelledby="email-sender-setup-title">
			<div class="card preset-tonal-primary p-4">
				<p id="email-sender-setup-title" class="font-semibold">What happens next?</p>
				<ol class="mt-3 grid gap-2 text-sm">
					<li>1. Add the address members should see.</li>
					<li>2. Copy any DNS records to your domain provider.</li>
					<li>3. Click Verify. DNS can take a little time.</li>
				</ol>
			</div>
			{#if domainReturnBanner}
				<div
					role={domainReturnBanner.tone === 'error' ? 'alert' : 'status'}
					class="text-surface-950 flex items-start gap-2.5 px-4 py-3 text-sm font-medium {domainReturnBanner.tone ===
					'success'
						? 'bg-success-500'
						: domainReturnBanner.tone === 'warning'
							? 'bg-warning-500'
							: 'bg-error-500'}"
				>
					{#if domainReturnBanner.tone === 'success'}
						<IconCheck class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
					{:else if domainReturnBanner.tone === 'warning'}
						<IconTriangleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
					{:else}
						<IconCircleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
					{/if}
					<p class="m-0 min-w-0 leading-snug">{domainReturnBanner.message}</p>
				</div>
			{/if}
			{#if visibleDomainOrders.length}
				<section
					aria-label="Domain registration orders"
					class="border-surface-700 bg-surface-900 border-t-tertiary-500 grid gap-3 border border-t-4 p-4"
				>
					<p class="text-surface-300 m-0 text-xs font-bold tracking-[0.18em] uppercase">
						Domain order status
					</p>
					<div class="grid gap-2">
						{#each visibleDomainOrders as orderItem (orderItem.id)}
							<article class="border-surface-700 bg-surface-950 grid gap-1.5 border p-3 text-xs">
								<div class="flex flex-wrap items-center justify-between gap-2">
									<span class="text-surface-50 font-bold">{orderItem.domain}</span>
									<span
										class="badge {orderItem.tone === 'success'
											? 'bg-success-500 text-surface-950'
											: orderItem.tone === 'warning'
												? 'bg-warning-500 text-surface-950'
												: 'bg-error-500 text-surface-950'}"
									>
										{orderItem.badgeLabel}
									</span>
								</div>
								<p class="text-surface-300 m-0 leading-snug">{orderItem.summary}</p>
								{#if orderItem.canRetry || orderItem.canRefund}
									<div class="mt-1 flex flex-wrap gap-1.5">
										{#if orderItem.canRetry}
											<button
												class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
												type="button"
												onclick={() => void recoverSiteDomainOrder(orderItem, 'retry')}
												disabled={Boolean(domainOrderRecoveryBusy)}
											>
												<IconRefresh
													class="h-3.5 w-3.5 {domainOrderRecoveryBusy === `${orderItem.id}:retry`
														? 'motion-safe:animate-spin'
														: ''}"
												/>
												{domainOrderRecoveryBusy === `${orderItem.id}:retry`
													? 'Checking…'
													: 'Reconcile / retry'}
											</button>
										{/if}
										{#if orderItem.canRefund}
											<button
												class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
												type="button"
												onclick={() => void recoverSiteDomainOrder(orderItem, 'refund')}
												disabled={Boolean(domainOrderRecoveryBusy)}
											>
												{domainOrderRecoveryBusy === `${orderItem.id}:refund`
													? 'Refunding…'
													: 'Refund payment'}
											</button>
										{/if}
									</div>
								{/if}
							</article>
						{/each}
					</div>
				</section>
			{/if}
			<details
				bind:open={domainPurchaseOpen}
				class="border-surface-700 bg-surface-900 border-t-primary-500 border border-t-4"
			>
				<summary class="text-surface-50 cursor-pointer p-4 font-bold uppercase">
					Need a domain?
				</summary>
				<div class="border-surface-800 border-t-2 p-4">
					{#if customDomainIngressEnabled}
						<DomainPurchasePanel
							groupSlug={group.slug}
							initialSearchQuery={group.slug || ''}
							defaultContact={{
								email: group.public_contact_email || group.contact_email || '',
								city: group.city || '',
								state: group.state_region || '',
								country: 'US'
							}}
							returnPath={`/groups/${group.slug}/manage/email?view=senders&domain_payment=return`}
							title="Find a domain"
							onOrderUpdated={handleDomainOrderUpdated}
						/>
					{:else}
						<div
							data-testid="email-domain-purchase-paused-notice"
							role="status"
							class="border-warning-500 bg-surface-950 grid gap-3 border-2 p-4 text-sm"
						>
							<div class="flex items-start gap-2.5">
								<IconTriangleAlert
									class="text-warning-500 mt-0.5 h-5 w-5 shrink-0"
									aria-hidden="true"
								/>
								<div class="grid min-w-0 gap-1.5">
									<p class="text-surface-50 m-0 font-bold uppercase">
										Custom domain checkout is temporarily paused
									</p>
									<p class="text-surface-200 m-0 leading-snug">
										New domain purchases are paused while custom-domain HTTPS routing finishes
										rollout. Your club’s included website address is live today, and you can verify
										any existing domain on this page:
									</p>
								</div>
							</div>
							<a
								class="btn preset-outlined-surface-500 border-surface-500 text-surface-50 w-fit max-w-full border-2"
								href={includedMicrositeUrl}
								target="_blank"
								rel="noreferrer"
							>
								<span class="truncate">{includedMicrositeUrl}</span>
								<IconExternalLink class="h-4 w-4 shrink-0" />
							</a>
						</div>
					{/if}
				</div>
			</details>
			<a
				class="btn preset-tonal-surface"
				href={`/groups/${group.slug}/manage/presence?view=address`}
				><IconExternalLink class="h-4 w-4" /> Website domains</a
			>
		</LandmarkAside>
	</TabPanelShell>
</div>
