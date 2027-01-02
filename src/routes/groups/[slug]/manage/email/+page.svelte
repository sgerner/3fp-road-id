<script>
	import { beforeNavigate, goto } from '$app/navigation';
	import { onMount, tick, untrack } from 'svelte';
	import { focusScrollTarget } from '#lib/client/focusTarget.js';
	import { createUnsavedNavigationGuard, replaceShallowQueryParam } from '#lib/client/navigation';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconAtSign from '@lucide/svelte/icons/at-sign';
	import IconBadgeCheck from '@lucide/svelte/icons/badge-check';
	import IconCalendarClock from '@lucide/svelte/icons/calendar-clock';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconCircleAlert from '@lucide/svelte/icons/circle-alert';
	import IconClock from '@lucide/svelte/icons/clock-3';
	import IconCopy from '@lucide/svelte/icons/copy';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconFileText from '@lucide/svelte/icons/file-text';
	import IconGlobe from '@lucide/svelte/icons/earth';
	import IconHistory from '@lucide/svelte/icons/rotate-ccw-clock';
	import IconMail from '@lucide/svelte/icons/mail';
	import IconPalette from '@lucide/svelte/icons/palette';
	import IconPencil from '@lucide/svelte/icons/pencil';
	import IconRefresh from '@lucide/svelte/icons/refresh-cw';
	import IconSave from '@lucide/svelte/icons/save';
	import IconSend from '@lucide/svelte/icons/send';
	import IconSettings from '@lucide/svelte/icons/settings-2';
	import IconStar from '@lucide/svelte/icons/star';
	import IconTrash from '@lucide/svelte/icons/trash-2';
	import IconUsers from '@lucide/svelte/icons/users';
	import GroupEmailCanvas from '#lib/components/groups/GroupEmailCanvas.svelte';
	import ManageActionRow from '#lib/components/groups/ManageActionRow.svelte';
	import ManageCardHeader from '#lib/components/groups/ManageCardHeader.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import RovingTab from '#lib/components/ui/RovingTab.svelte';
	import RovingTabList from '#lib/components/ui/RovingTabList.svelte';
	import TabPanelShell from '#lib/components/ui/TabPanelShell.svelte';
	import {
		EMAIL_BRAND_PRESETS,
		EMAIL_PURPOSES,
		MAX_EMAIL_HTML_LENGTH,
		blocksFromBodyTemplate,
		createDefaultEmailDraft,
		createPurposeBlocks,
		getCampaignReadiness,
		renderCampaignHtml,
		renderCampaignText
	} from '#lib/groups/emailEditor';

	/** @type {Record<string, any>} */
	let { data } = $props();
	const uid = $props.id();
	const eyebrowLabelClass = 'text-surface-300 text-xs font-bold tracking-[0.18em] uppercase';
	const fieldControlClass =
		'input border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 border-2';
	/** @type {any} */
	const group = $derived(data.group ?? {});
	const canManageSiteDomains = $derived(Boolean(data.canManageSiteDomains));
	/** @type {any} */
	const clone = (value) => structuredClone($state.snapshot(value));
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
		const hasEditorBlocks = Array.isArray(editor.blocks);
		const fallbackBlocks = !hasEditorBlocks
			? blocksFromBodyTemplate(campaign?.body_template, editorGroup.website_url)
			: [];
		return {
			...baseDraft,
			...editor,
			blocks: hasEditorBlocks
				? editor.blocks
				: fallbackBlocks.length
					? fallbackBlocks
					: baseDraft.blocks,
			campaignName: campaign?.campaign_name || editor.campaignName || 'Untitled campaign',
			subject:
				typeof campaign?.subject_template === 'string'
					? campaign.subject_template
					: editor.subject || '',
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
	const siteDomains = $derived(Array.isArray(data.siteDomains) ? data.siteDomains : []);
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
	let emailCanvas = $state(null);
	/** @type {any} */
	let mobilePaletteOpen = $state(false);
	/** @type {'' | 'template' | 'audience' | 'sender' | 'colors'} */
	let openSetupPanel = $state('');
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
	/** @type {string} */
	let mutatingSenderId = $state('');
	/** @type {string} */
	let editingSenderId = $state('');
	/** @type {{ from_name: string, reply_to_email: string }} */
	let editSenderForm = $state({ from_name: '', reply_to_email: '' });
	/** @type {any} */
	let senderNotice = $state('');
	/** @type {any} */
	let senderError = $state('');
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
	let confirmDialogOpen = $state(false);
	/**
	 * @type {{
	 *   title: string;
	 *   description: string;
	 *   details: Array<{ label: string; value: string }>;
	 *   warning: string;
	 *   confirmLabel: string;
	 *   busyLabel: string;
	 *   cancelLabel: string;
	 *   tone: 'danger' | 'warning' | 'primary';
	 *   returnFocusEl: HTMLElement | null;
	 *   onConfirm: () => void | Promise<void>;
	 * }}
	 */
	let confirmDialogConfig = $state({
		title: '',
		description: '',
		details: [],
		warning: '',
		confirmLabel: 'Confirm',
		busyLabel: '',
		cancelLabel: 'Cancel',
		tone: 'danger',
		returnFocusEl: null,
		onConfirm: () => {}
	});

	/**
	 * @param {Event | null | undefined} [event]
	 * @returns {HTMLElement | null}
	 */
	function resolveTriggerElement(event) {
		if (event?.currentTarget instanceof HTMLElement) {
			return event.currentTarget;
		}
		if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
			return document.activeElement;
		}
		return null;
	}

	/**
	 * @param {string} elementId
	 */
	function setConfirmReturnFocus(elementId) {
		if (typeof document === 'undefined') return;
		const target = document.getElementById(elementId);
		if (target instanceof HTMLElement) {
			confirmDialogConfig = {
				...confirmDialogConfig,
				returnFocusEl: target
			};
		}
	}

	/**
	 * @param {{
	 *   title: string;
	 *   description?: string;
	 *   details?: Array<{ label: string; value: string }>;
	 *   warning?: string;
	 *   confirmLabel?: string;
	 *   busyLabel?: string;
	 *   cancelLabel?: string;
	 *   tone?: 'danger' | 'warning' | 'primary';
	 *   returnFocusEl?: HTMLElement | null;
	 *   onConfirm: () => void | Promise<void>;
	 * }} config
	 */
	function openConfirmDialog(config) {
		confirmDialogConfig = {
			title: config.title,
			description: config.description || '',
			details: Array.isArray(config.details) ? config.details : [],
			warning: config.warning || '',
			confirmLabel: config.confirmLabel || 'Confirm',
			busyLabel: config.busyLabel || '',
			cancelLabel: config.cancelLabel || 'Cancel',
			tone: config.tone || 'danger',
			returnFocusEl: config.returnFocusEl ?? null,
			onConfirm: config.onConfirm
		};
		confirmDialogOpen = true;
	}

	/** @type {any} */
	const dirty = $derived(JSON.stringify(draft) !== savedSnapshot);
	/** @type {'not_saved' | 'unsaved' | 'saved'} */
	const saveStatus = $derived(!currentCampaignId ? 'not_saved' : dirty ? 'unsaved' : 'saved');
	/** @type {string} */
	const activePurposeLabel = $derived(
		EMAIL_PURPOSES.find((item) => item.id === draft.purpose)?.label || 'Newsletter'
	);
	/** @type {string} */
	const activeBrandLabel = $derived(
		EMAIL_BRAND_PRESETS.find((item) => item.id === draft.brandPresetId)?.label || 'Group brand'
	);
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
	/** @type {string} */
	const selectedSenderLabel = $derived(
		selectedSender?.from_email_address ||
			selectedSender?.domain ||
			(verifiedSenderCount > 0 ? 'Choose sender' : 'No verified sender')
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
	 * @param {{ fromTablist?: boolean }} [options]
	 */
	async function selectView(view, { fromTablist = false } = {}) {
		activeView = view;
		void replaceShallowQueryParam('view', view);
		if (view === 'review' && !fromTablist) {
			await tick();
			focusScrollTarget('email-send-review-title');
		}
	}

	function clearMessages() {
		notice = '';
		error = '';
	}

	function campaignPayload() {
		return {
			campaign_name: String(draft.campaignName || '').trim() || 'Untitled campaign',
			subject_template: String(draft.subject || ''),
			body_template: draft.blocks.length > 0 ? previewHtml : '',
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
		const stillExists = senderDomains.some((row) => row.id === draft.senderDomainId);
		if (!draft.senderDomainId || !stillExists) {
			draft.senderDomainId =
				senderDomains.find((row) => row.is_default && row.ses_verified_for_sending)?.id ||
				senderDomains.find((row) => row.ses_verified_for_sending)?.id ||
				'';
		}
	}

	async function saveDraft() {
		clearMessages();
		if (previewHtml.length > MAX_EMAIL_HTML_LENGTH) {
			error = 'Shorten the message before saving.';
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

	/**
	 * @param {'template' | 'audience' | 'sender' | 'colors'} panel
	 */
	function toggleSetupPanel(panel) {
		openSetupPanel = openSetupPanel === panel ? '' : panel;
	}

	/**
	 * @param {string} key
	 */
	function readinessFixLabel(key) {
		if (key === 'subject') return 'Add subject';
		if (key === 'content') return draft.blocks.length === 0 ? 'Add content' : 'Edit message';
		if (key === 'audience') return 'Choose audience';
		if (key === 'sender') return verifiedSenderCount === 0 ? 'Set up sender' : 'Choose sender';
		if (key === 'links') return 'Fix links';
		if (key === 'alt') return 'Add alt text';
		return 'Edit blocks';
	}

	/**
	 * @param {string} key
	 */
	async function fixReadinessIssue(key) {
		if (key === 'subject') {
			openSetupPanel = '';
			await selectView('compose');
			await tick();
			focusScrollTarget('email-subject-input');
			return;
		}
		if (key === 'audience') {
			openSetupPanel = 'audience';
			await selectView('compose');
			await tick();
			focusScrollTarget('email-audience-first-option');
			return;
		}
		if (key === 'sender') {
			if (verifiedSenderCount === 0) {
				await selectView('senders');
				await tick();
				focusScrollTarget(`${uid}-sender-from-name`);
				return;
			}
			openSetupPanel = 'sender';
			await selectView('compose');
			await tick();
			focusScrollTarget('email-sender-select');
			return;
		}
		openSetupPanel = '';
		await selectView('compose');
		await tick();
		focusScrollTarget('email-design-canvas');
	}

	/**
	 * @param {Event | null} [event]
	 */
	async function sendNow(event = null) {
		clearMessages();
		if (blockingIssues.length) {
			error = `Fix these before sending: ${blockingIssues.map((item) => item.label).join('; ')}.`;
			await selectView('review');
			await tick();
			focusScrollTarget('email-send-review-title');
			return;
		}
		const recipientSummary = `${selectedAudienceCount.toLocaleString()} ${selectedAudienceCount === 1 ? 'person' : 'people'}`;
		const subjectSummary = String(draft.subject || '').trim() || 'Untitled subject';
		const senderSummary = selectedSender?.formatted_from_address || selectedSenderLabel;
		openConfirmDialog({
			title: 'Send email now?',
			description: `Send this email to ${recipientSummary} now?`,
			details: [
				{ label: 'Recipients', value: recipientSummary },
				{ label: 'Subject', value: subjectSummary },
				{ label: 'Sender', value: senderSummary }
			],
			warning: 'This cannot be undone once sending begins.',
			confirmLabel: 'Send now',
			busyLabel: 'Sending…',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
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
					setConfirmReturnFocus('email-campaigns-heading');
					notice = `Email sent to ${Number(result?.sent_count || 0).toLocaleString()} people.`;
				} catch (cause) {
					error = cause?.message || 'Unable to send this email.';
				} finally {
					busy = false;
				}
			}
		});
	}

	/**
	 * @param {Event | null} [event]
	 */
	async function scheduleSend(event = null) {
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
		const scheduledIso = scheduledDate.toISOString();
		const scheduledLabel = formatDate(scheduledIso);
		const recipientSummary = `${selectedAudienceCount.toLocaleString()} ${selectedAudienceCount === 1 ? 'person' : 'people'}`;
		const subjectSummary = String(draft.subject || '').trim() || 'Untitled subject';
		const senderSummary = selectedSender?.formatted_from_address || selectedSenderLabel;
		openConfirmDialog({
			title: 'Schedule email?',
			description: `Schedule this email for ${scheduledLabel}?`,
			details: [
				{ label: 'Scheduled time', value: scheduledLabel },
				{ label: 'Recipients', value: recipientSummary },
				{ label: 'Subject', value: subjectSummary },
				{ label: 'Sender', value: senderSummary }
			],
			confirmLabel: 'Schedule email',
			busyLabel: 'Scheduling…',
			cancelLabel: 'Cancel',
			tone: 'primary',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
				try {
					busy = true;
					const campaign = await persistCampaign();
					await api(`/api/groups/${group.slug}/membership/emails/${campaign.id}/schedule`, {
						method: 'POST',
						body: JSON.stringify({ scheduled_at: scheduledIso })
					});
					await refreshHistory();
					startNewDraft(false);
					selectView('campaigns');
					setConfirmReturnFocus('email-campaigns-heading');
					notice = `Email scheduled for ${scheduledLabel}.`;
				} catch (cause) {
					error = cause?.message || 'Unable to schedule this email.';
				} finally {
					busy = false;
				}
			}
		});
	}

	function applyStartNewDraft() {
		draft = createDraft();
		currentCampaignId = '';
		canvasKey += 1;
		savedSnapshot = JSON.stringify(draft);
		scheduleAt = '';
		clearMessages();
		selectView('compose');
	}

	/**
	 * @param {any} [confirmDiscard]
	 * @param {Event | null} [event]
	 */
	function startNewDraft(confirmDiscard = true, event = null) {
		if (confirmDiscard && dirty) {
			openConfirmDialog({
				title: 'Discard unsaved draft?',
				description: 'Discard the current unsaved draft and start a new email?',
				confirmLabel: 'Discard draft',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: resolveTriggerElement(event),
				onConfirm: () => {
					applyStartNewDraft();
				}
			});
			return;
		}
		applyStartNewDraft();
	}

	/**
	 * @param {any} campaign
	 */
	function applyLoadCampaign(campaign) {
		draft = hydrateCampaign(campaign);
		currentCampaignId = campaign.status === 'draft' ? campaign.id : '';
		canvasKey += 1;
		savedSnapshot = campaign.status === 'draft' ? JSON.stringify(draft) : '';
		clearMessages();
		selectView('compose');
	}

	/**
	 * @param {any} campaign
	 * @param {Event | null} [event]
	 */
	function loadCampaign(campaign, event = null) {
		if (dirty) {
			openConfirmDialog({
				title: 'Discard unsaved changes?',
				description: 'Discard the current unsaved changes and open this draft?',
				confirmLabel: 'Discard and open',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: resolveTriggerElement(event),
				onConfirm: () => {
					applyLoadCampaign(campaign);
					setConfirmReturnFocus('email-studio-heading');
				}
			});
			return;
		}
		applyLoadCampaign(campaign);
	}

	/**
	 * @param {any} campaign
	 */
	function applyDuplicateCampaign(campaign) {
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
	 * @param {Event | null} [event]
	 */
	function duplicateCampaign(campaign, event = null) {
		if (dirty) {
			openConfirmDialog({
				title: 'Discard unsaved changes?',
				description: 'Discard the current unsaved changes and duplicate this campaign?',
				confirmLabel: 'Discard and duplicate',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: resolveTriggerElement(event),
				onConfirm: () => {
					applyDuplicateCampaign(campaign);
					setConfirmReturnFocus('email-studio-heading');
				}
			});
			return;
		}
		applyDuplicateCampaign(campaign);
	}

	/**
	 * @param {any} campaign
	 * @param {Event | null} [event]
	 */
	async function unscheduleCampaign(campaign, event = null) {
		if (!campaign?.id) return;
		const campaignTitle =
			campaign.campaign_name || campaign.subject_template || 'Untitled campaign';
		const details = [{ label: 'Campaign', value: campaignTitle }];
		if (campaign.scheduled_at) {
			details.push({ label: 'Scheduled time', value: formatDate(campaign.scheduled_at) });
		}
		openConfirmDialog({
			title: 'Return scheduled email to draft?',
			description: 'Return this scheduled email to draft so you can edit or reschedule it?',
			details,
			confirmLabel: 'Return to draft',
			busyLabel: 'Returning…',
			cancelLabel: 'Keep scheduled',
			tone: 'warning',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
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
						setConfirmReturnFocus('email-studio-heading');
					} else {
						setConfirmReturnFocus('email-campaigns-heading');
					}
					notice = 'Scheduled email returned to draft.';
				} catch (cause) {
					error = cause?.message || 'Unable to unschedule this email.';
				} finally {
					busy = false;
				}
			}
		});
	}

	/**
	 * @param {any} campaign
	 * @param {Event | null} [event]
	 */
	async function cancelCampaign(campaign, event = null) {
		if (!campaign?.id) return;
		const campaignTitle =
			campaign.campaign_name || campaign.subject_template || 'Untitled campaign';
		const details = [{ label: 'Campaign', value: campaignTitle }];
		if (campaign.scheduled_at) {
			details.push({ label: 'Scheduled time', value: formatDate(campaign.scheduled_at) });
		}
		openConfirmDialog({
			title: 'Cancel scheduled email?',
			description: 'Cancel this scheduled email? You can still duplicate it later if needed.',
			details,
			confirmLabel: 'Cancel email',
			busyLabel: 'Cancelling…',
			cancelLabel: 'Keep scheduled',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
				clearMessages();
				try {
					busy = true;
					await api(`/api/groups/${group.slug}/membership/emails/${campaign.id}/cancel`, {
						method: 'POST'
					});
					await refreshHistory();
					setConfirmReturnFocus('email-campaigns-heading');
					notice = 'Scheduled email cancelled.';
				} catch (cause) {
					error = cause?.message || 'Unable to cancel this email.';
				} finally {
					busy = false;
				}
			}
		});
	}

	/**
	 * @param {any} purposeId
	 */
	function commitPurpose(purposeId) {
		const purpose = EMAIL_PURPOSES.find((item) => item.id === purposeId);
		draft.purpose = purposeId;
		draft.blocks = createPurposeBlocks(purposeId, editorGroup);
		draft.campaignName = `${group.name || 'Group'} ${purpose?.label || 'campaign'}`;
		canvasKey += 1;
	}

	/**
	 * @param {any} purposeId
	 * @param {Event | null} [event]
	 */
	function applyPurpose(purposeId, event = null) {
		if (purposeId === draft.purpose) return;
		if (draft.blocks.length) {
			openConfirmDialog({
				title: 'Replace message layout?',
				description: 'Replace the current message layout with this starter?',
				confirmLabel: 'Replace layout',
				cancelLabel: 'Keep layout',
				tone: 'warning',
				returnFocusEl: resolveTriggerElement(event),
				onConfirm: () => {
					commitPurpose(purposeId);
				}
			});
			return;
		}
		commitPurpose(purposeId);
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

	/**
	 * @param {any} sender
	 */
	function startEditSender(sender) {
		senderNotice = '';
		senderError = '';
		editingSenderId = sender.id;
		editSenderForm = {
			from_name: sender.from_name || '',
			reply_to_email: sender.reply_to_email || ''
		};
	}

	function cancelEditSender() {
		editingSenderId = '';
		editSenderForm = { from_name: '', reply_to_email: '' };
	}

	/**
	 * @param {string} senderId
	 */
	async function saveSenderEdit(senderId) {
		senderNotice = '';
		senderError = '';
		try {
			mutatingSenderId = senderId;
			await api(`/api/groups/${group.slug}/email/domains/${senderId}`, {
				method: 'PATCH',
				body: JSON.stringify({
					from_name: editSenderForm.from_name,
					reply_to_email: editSenderForm.reply_to_email
				})
			});
			await refreshSenders();
			editingSenderId = '';
			senderNotice = 'Sender details updated.';
		} catch (cause) {
			senderError = cause?.message || 'Unable to update this sender.';
		} finally {
			mutatingSenderId = '';
		}
	}

	/**
	 * @param {any} sender
	 */
	async function setDefaultSender(sender) {
		senderNotice = '';
		senderError = '';
		try {
			mutatingSenderId = sender.id;
			await api(`/api/groups/${group.slug}/email/domains/${sender.id}`, {
				method: 'PATCH',
				body: JSON.stringify({ is_default: true })
			});
			await refreshSenders();
			senderNotice = `${sender.from_email_address || sender.domain} is now the default sender.`;
		} catch (cause) {
			senderError = cause?.message || 'Unable to set the default sender.';
		} finally {
			mutatingSenderId = '';
		}
	}

	/**
	 * @param {any} sender
	 * @param {Event | null} [event]
	 */
	async function removeSender(sender, event = null) {
		const address = sender.from_email_address || sender.domain || 'this sender';
		openConfirmDialog({
			title: 'Remove sender?',
			description: `Remove ${address}? You can add and verify it again later.`,
			details: [{ label: 'Sender', value: address }],
			confirmLabel: 'Remove sender',
			busyLabel: 'Removing…',
			cancelLabel: 'Cancel',
			tone: 'danger',
			returnFocusEl: resolveTriggerElement(event),
			onConfirm: async () => {
				senderNotice = '';
				senderError = '';
				try {
					mutatingSenderId = sender.id;
					await api(`/api/groups/${group.slug}/email/domains/${sender.id}`, { method: 'DELETE' });
					if (editingSenderId === sender.id) editingSenderId = '';
					await refreshSenders();
					setConfirmReturnFocus('email-senders-heading');
					senderNotice = `Removed ${address}.`;
				} catch (cause) {
					senderError = cause?.message || 'Unable to remove this sender.';
				} finally {
					mutatingSenderId = '';
				}
			}
		});
	}

	let leaveConfirmOpen = $state(false);
	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => dirty && !busy,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});

	onMount(() => {
		const urlObj = new URL(window.location.href);
		const requestedView = urlObj.searchParams.get('view');
		if (views.some((view) => view.id === requestedView)) {
			activeView = requestedView;
		}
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
	<header id="email-studio-heading" tabindex="-1" class="card preset-tonal-surface p-3 sm:p-4">
		<ManageCardHeader
			as="h1"
			title="Newsletter Studio"
			titleClass="h3 sm:h2"
			eyebrow="Communications · Email"
			align="start"
		>
			{#snippet iconSlot()}
				<span class="card preset-tonal-primary shrink-0 p-2"><IconMail class="h-5 w-5" /></span>
			{/snippet}
			{#snippet badges()}
				{#if saveStatus === 'not_saved'}
					<span class="badge preset-tonal-warning" data-testid="save-status-badge">Not saved</span>
				{:else if saveStatus === 'unsaved'}
					<span class="badge preset-tonal-warning" data-testid="save-status-badge"
						>Unsaved changes</span
					>
				{:else}
					<span class="badge preset-tonal-success" data-testid="save-status-badge"
						><IconCheck class="h-3 w-3" /> Saved</span
					>
				{/if}
			{/snippet}
			{#snippet actions()}
				<button
					class="btn preset-tonal-surface"
					type="button"
					onclick={(event) => startNewDraft(true, event)}
					disabled={busy}>New email</button
				>
				<button
					class="btn preset-filled-primary-500"
					type="button"
					onclick={saveDraft}
					disabled={busy}><IconSave class="h-4 w-4" /> Save draft</button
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
			onSelect={(nextView) => selectView(nextView, { fromTablist: true })}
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
			<div
				class="card preset-tonal-warning flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
			>
				<span class="font-medium">
					Verify a sender address before sending. You can draft and save now.
				</span>
				<button
					class="btn btn-sm preset-filled-warning-500"
					type="button"
					onclick={() => selectView('senders')}
					><IconSettings class="h-4 w-4" /> Set up sender</button
				>
			</div>
		{/if}

		<section aria-label="Email setup" class="card preset-tonal-surface grid min-w-0 gap-3 p-3">
			<div class="flex min-w-0 flex-wrap items-center gap-2">
				<div
					class="email-subject-field border-surface-600-400 bg-surface-50-950 text-surface-950-50 focus-within:border-surface-950 dark:focus-within:border-primary-500 flex max-w-full min-w-0 flex-1 basis-52 items-center gap-2 rounded-lg border px-2.5 py-1.5 sm:basis-64 sm:px-3"
				>
					<label
						for="email-subject-input"
						class="text-surface-700-300 shrink-0 text-xs font-semibold whitespace-nowrap"
					>
						Subject line
					</label>
					<span class="bg-surface-300-700 h-4 w-px shrink-0" aria-hidden="true"></span>
					<input
						id="email-subject-input"
						class="placeholder:text-surface-600-400 min-w-0 flex-1 border-0 bg-transparent p-0 text-sm focus:ring-0 focus:outline-none"
						bind:value={draft.subject}
						maxlength="300"
						placeholder="A useful reason to open"
					/>
					<span class="text-surface-700-300 hidden shrink-0 text-xs tabular-nums sm:inline"
						>{draft.subject.length}/300</span
					>
				</div>
				<div class="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
					<button
						class="btn btn-sm max-w-full min-w-0 {openSetupPanel === 'template'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						aria-expanded={openSetupPanel === 'template'}
						aria-controls={openSetupPanel === 'template' ? 'email-setup-panel-template' : undefined}
						onclick={() => toggleSetupPanel('template')}
					>
						<IconFileText class="h-4 w-4 shrink-0" />
						<span class="truncate">Template: {activePurposeLabel}</span>
						<IconChevronDown
							class="h-3.5 w-3.5 shrink-0 transition-transform {openSetupPanel === 'template'
								? 'rotate-180'
								: ''}"
						/>
					</button>
					<button
						class="btn btn-sm max-w-full min-w-0 {openSetupPanel === 'audience'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						aria-expanded={openSetupPanel === 'audience'}
						aria-controls={openSetupPanel === 'audience' ? 'email-setup-panel-audience' : undefined}
						onclick={() => toggleSetupPanel('audience')}
					>
						<IconUsers class="h-4 w-4 shrink-0" />
						<span class="truncate"
							>Audience: {selectedAudienceCount.toLocaleString()}
							{selectedAudienceCount === 1 ? 'recipient' : 'recipients'}</span
						>
						<IconChevronDown
							class="h-3.5 w-3.5 shrink-0 transition-transform {openSetupPanel === 'audience'
								? 'rotate-180'
								: ''}"
						/>
					</button>
					<button
						class="btn btn-sm max-w-full min-w-0 {openSetupPanel === 'sender'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						aria-expanded={openSetupPanel === 'sender'}
						aria-controls={openSetupPanel === 'sender' ? 'email-setup-panel-sender' : undefined}
						onclick={() => toggleSetupPanel('sender')}
					>
						<IconAtSign class="h-4 w-4 shrink-0" />
						<span class="max-w-44 truncate">From: {selectedSenderLabel}</span>
						<IconChevronDown
							class="h-3.5 w-3.5 shrink-0 transition-transform {openSetupPanel === 'sender'
								? 'rotate-180'
								: ''}"
						/>
					</button>
					<button
						class="btn btn-sm max-w-full min-w-0 {openSetupPanel === 'colors'
							? 'preset-filled-primary-500'
							: 'preset-tonal-surface'}"
						type="button"
						aria-expanded={openSetupPanel === 'colors'}
						aria-controls={openSetupPanel === 'colors' ? 'email-setup-panel-colors' : undefined}
						onclick={() => toggleSetupPanel('colors')}
					>
						<IconPalette class="h-4 w-4 shrink-0" />
						<span class="truncate">Colors: {activeBrandLabel}</span>
						<IconChevronDown
							class="h-3.5 w-3.5 shrink-0 transition-transform {openSetupPanel === 'colors'
								? 'rotate-180'
								: ''}"
						/>
					</button>
				</div>
			</div>

			{#if openSetupPanel === 'template'}
				<div id="email-setup-panel-template" class="preset-divider-top grid gap-4 pt-3">
					<div class="grid gap-3 sm:grid-cols-2">
						<label class="label">
							<span>Campaign name</span>
							<input
								id="email-campaign-name-input"
								class="input"
								bind:value={draft.campaignName}
								maxlength="120"
								placeholder="Untitled campaign"
							/>
						</label>
						<label class="label">
							<span>Inbox preview</span>
							<input
								id="email-preheader-input"
								class="input"
								bind:value={draft.preheader}
								maxlength="180"
								placeholder="Complete the thought"
							/>
						</label>
					</div>
					<div>
						<p class="mb-2 text-xs font-semibold tracking-wide uppercase opacity-65">
							Starter layouts
						</p>
						<div class="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
							{#each EMAIL_PURPOSES as purpose}
								<button
									class="card cursor-pointer p-3 text-left {draft.purpose === purpose.id
										? 'preset-filled-primary-500'
										: 'preset-tonal-surface hover:preset-tonal-primary'}"
									type="button"
									aria-pressed={draft.purpose === purpose.id}
									onclick={(event) => applyPurpose(purpose.id, event)}
								>
									<span class="block font-semibold">{purpose.label}</span>
									<span class="mt-1 block text-xs opacity-65">{purpose.description}</span>
								</button>
							{/each}
						</div>
					</div>
				</div>
			{/if}

			{#if openSetupPanel === 'audience'}
				<div id="email-setup-panel-audience" class="preset-divider-top grid gap-2 pt-3">
					<fieldset class="m-0 min-w-0 border-0 p-0" aria-describedby="email-audience-summary">
						<legend class="p-0 text-sm font-semibold">Send to</legend>
						<ManageActionRow class="mt-2">
							{#each audienceOptions as option, optionIndex}
								<label
									class="email-audience-pill btn btn-sm cursor-pointer {draft.audienceStatuses.includes(
										option.id
									)
										? 'preset-filled-primary-500'
										: 'preset-tonal-surface'}"
								>
									<input
										id={optionIndex === 0 ? 'email-audience-first-option' : undefined}
										class="sr-only"
										type="checkbox"
										checked={draft.audienceStatuses.includes(option.id)}
										onchange={(event) => toggleAudience(option.id, event.currentTarget.checked)}
									/>
									{option.label} · {data.audienceSummary?.[option.id] || 0}
								</label>
							{/each}
							<label
								class="email-audience-pill btn btn-sm cursor-pointer {draft.includeNewsletterSubscribers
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
						<p id="email-audience-summary" class="mt-2 mb-0 text-xs opacity-60">
							{selectedAudienceCount.toLocaleString()} selected · maximum 2,000 per campaign · people
							on more than one list receive one email
						</p>
					</fieldset>
				</div>
			{/if}

			{#if openSetupPanel === 'sender'}
				<div id="email-setup-panel-sender" class="preset-divider-top grid gap-2 pt-3">
					<div class="flex flex-wrap items-end gap-3">
						<label class="label min-w-0 flex-1">
							<span>From</span>
							<select id="email-sender-select" class="select" bind:value={draft.senderDomainId}>
								<option value="">Choose a verified sender</option>
								{#each senderDomains.filter((row) => row.ses_verified_for_sending) as sender}
									<option value={sender.id}>
										{sender.formatted_from_address || sender.from_email_address}
									</option>
								{/each}
							</select>
						</label>
						<button
							class="btn preset-tonal-surface"
							type="button"
							onclick={() => selectView('senders')}
						>
							<IconSettings class="h-4 w-4" /> Manage senders
						</button>
					</div>
				</div>
			{/if}

			{#if openSetupPanel === 'colors'}
				<div id="email-setup-panel-colors" class="preset-divider-top grid gap-2 pt-3">
					<p class="text-sm font-semibold">Email colors</p>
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
			{/if}
		</section>

		<div class="card preset-outlined-surface-200-800 overflow-hidden">
			{#key canvasKey}<GroupEmailCanvas
					bind:this={emailCanvas}
					bind:mobilePaletteOpen
					blocks={draft.blocks}
					brand={draft.brand}
					groupName={group.name}
					defaultActionUrl={editorGroup.website_url}
					onchange={(blocks) => (draft.blocks = blocks)}
				/>{/key}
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
			<iframe
				class="h-60 min-h-60 w-full sm:h-80 sm:min-h-80 xl:h-auto xl:min-h-[48rem]"
				title="Email preview"
				sandbox=""
				srcdoc={previewHtml}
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
					{#each readiness as check (check.key)}
						<div
							class="{check.ready
								? 'preset-tonal-success'
								: check.blocking
									? 'preset-tonal-error'
									: 'preset-tonal-warning'} flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
						>
							<div class="flex min-w-0 items-start gap-2">
								{#if check.ready}
									<IconCheck class="mt-0.5 h-4 w-4 shrink-0" />
								{:else}
									<IconCircleAlert class="mt-0.5 h-4 w-4 shrink-0" />
								{/if}
								<span>{check.label}</span>
							</div>
							{#if !check.ready}
								<button
									class="btn btn-sm preset-tonal-surface shrink-0"
									type="button"
									data-readiness-fix={check.key}
									onclick={() => fixReadinessIssue(check.key)}
								>
									<span>{readinessFixLabel(check.key)}</span>
									<IconArrowRight class="h-3.5 w-3.5" />
								</button>
							{/if}
						</div>
					{/each}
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
		<div id="email-campaigns-heading" tabindex="-1" class="card preset-tonal-surface p-4">
			<ManageCardHeader
				title="Campaign library"
				titleClass="h4"
				subtitle="Drafts can be reopened. Sent or scheduled emails are duplicated before editing."
			>
				{#snippet actions()}
					<button class="btn preset-tonal-surface" type="button" onclick={refreshHistory}
						><IconRefresh class="h-4 w-4" /> Refresh</button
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
							title={campaign.campaign_name || campaign.subject_template || 'Untitled campaign'}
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
							<p class="m-0 mt-1 line-clamp-2 text-sm opacity-65">
								{campaign.subject_template || 'No subject line yet'}
							</p>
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
									onclick={(event) => loadCampaign(campaign, event)}>Continue editing</button
								>{/if}{#if campaign.status === 'scheduled'}<button
									class="btn btn-sm preset-tonal-primary grow basis-auto"
									type="button"
									disabled={busy}
									onclick={(event) => unscheduleCampaign(campaign, event)}>Unschedule</button
								><button
									class="btn btn-sm preset-tonal-error grow basis-auto"
									type="button"
									disabled={busy}
									onclick={(event) => cancelCampaign(campaign, event)}>Cancel</button
								>{/if}<button
								class="btn btn-sm preset-tonal-surface grow basis-auto"
								type="button"
								onclick={(event) => duplicateCampaign(campaign, event)}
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
		class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(22rem,0.7fr)]"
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
						class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 w-full border-2 sm:w-auto"
						value={recordName}
						label="Copy name"
						copiedLabel="Copied name"
						ariaLabel={`Copy name for ${recordType} DNS record ${recordName}`}
						successMessage={`Copied ${recordType} DNS hostname ${recordName}.`}
						errorMessage="Unable to copy that DNS hostname."
						onError={() => (senderError = 'Unable to copy that DNS hostname.')}
					/>
					<CopyStatusButton
						class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 w-full border-2 sm:w-auto"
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
			<section
				class="border-surface-700 bg-surface-900 border-t-primary-500 grid gap-4 border border-t-4 p-4 [color-scheme:dark] sm:p-5"
			>
				<div>
					<h2
						id="email-senders-heading"
						tabindex="-1"
						class="text-surface-50! text-xl font-black uppercase"
					>
						Add a sending address
					</h2>
					<p class="text-surface-300 mt-1 text-sm">
						Use an inbox your members recognize. We’ll translate the technical DNS status into clear
						steps.
					</p>
				</div>
				{#if senderNotice}
					<div
						class="bg-success-500 text-surface-950 flex items-center gap-2 px-4 py-3 text-sm font-medium"
						role="status"
					>
						<IconCheck class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>{senderNotice}</span>
					</div>
				{/if}
				{#if senderError}
					<div
						class="bg-error-500 text-surface-950 flex items-center gap-2 px-4 py-3 text-sm font-medium"
						role="alert"
					>
						<IconCircleAlert class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span>{senderError}</span>
					</div>
				{/if}
				{#if registeredSiteDomains.length}
					<div class="flex flex-col gap-1.5">
						<label for="{uid}-sender-site-domain" class={eyebrowLabelClass}>
							Use a website domain
						</label>
						<ManageActionRow>
							{#snippet lead()}
								<select
									id="{uid}-sender-site-domain"
									class="select border-surface-500 bg-surface-950 text-surface-50 focus:border-primary-500 border-2 font-mono text-sm"
									bind:value={selectedSiteDomain}
								>
									<option value="">Use a website domain…</option>
									{#each registeredSiteDomains as domain (domain.domain)}
										<option value={domain.domain}>{domain.label}</option>
									{/each}
								</select>
							{/snippet}
							<button
								class="btn preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
								type="button"
								disabled={!selectedSiteDomain}
								onclick={applySelectedSiteDomain}
							>
								Use
							</button>
						</ManageActionRow>
					</div>
				{/if}
				<div class="grid gap-3 sm:grid-cols-2">
					<div class="flex flex-col gap-1.5">
						<label for="{uid}-sender-from-name" class={eyebrowLabelClass}>From name</label>
						<input
							id="{uid}-sender-from-name"
							class={fieldControlClass}
							bind:value={senderForm.from_name}
							placeholder={group.name}
						/>
					</div>
					<div class="flex flex-col gap-1.5">
						<label for="{uid}-sender-from-email" class={eyebrowLabelClass}>
							From and reply-to email
						</label>
						<input
							id="{uid}-sender-from-email"
							class="{fieldControlClass} font-mono"
							type="email"
							bind:value={senderForm.sender_email}
							placeholder="organizers@yourgroup.org"
						/>
					</div>
				</div>
				<ManageActionRow>
					{#snippet lead()}
						<label
							class="text-surface-50 flex min-h-11 cursor-pointer items-center gap-2.5 py-2 text-sm select-none"
						>
							<input
								class="checkbox border-surface-400 bg-surface-950 checked:border-secondary-500 checked:bg-secondary-500 border-2"
								type="checkbox"
								bind:checked={senderForm.is_default}
							/>
							<span>Make default sender</span>
						</label>
					{/snippet}
					<button
						class="btn preset-filled-primary-500"
						type="button"
						onclick={saveSender}
						disabled={senderBusy}><IconGlobe class="h-4 w-4" /> Add sender</button
					>
				</ManageActionRow>
			</section>
			<div class="grid gap-3">
				{#each senderDomains as sender (sender.id || sender.domain)}
					<article class="border-surface-700 bg-surface-900 grid gap-3 border p-4 sm:p-5">
						<ManageCardHeader
							as="div"
							title={sender.formatted_from_address || sender.from_email_address || sender.domain}
							titleClass="text-surface-50 font-bold"
							align="start"
						>
							{#snippet badges()}
								{#if sender.is_default}
									<span class="badge border-surface-500 bg-surface-950 text-surface-50 border">
										Default
									</span>
								{/if}
								<span
									class="badge {sender.ses_verified_for_sending
										? 'bg-success-500 text-surface-950'
										: 'bg-warning-500 text-surface-950'}"
								>
									{sender.ses_verified_for_sending ? 'Ready to send' : 'Needs verification'}
								</span>
							{/snippet}
							<p class="text-surface-300 m-0 mt-1 font-mono text-xs">
								DKIM: {sender.ses_dkim_status || 'pending'} · MAIL FROM: {sender.ses_mail_from_status ||
									'pending'}{#if sender.reply_to_email}
									<span> · Reply-to: {sender.reply_to_email}</span>{/if}
							</p>
							{#snippet actions()}
								<button
									class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
									type="button"
									onclick={() => verifySender(sender.id)}
									disabled={verifyingSenderId === sender.id || mutatingSenderId === sender.id}
								>
									<IconRefresh
										class="h-4 w-4 {verifyingSenderId === sender.id
											? 'motion-safe:animate-spin'
											: ''}"
									/>
									Verify
								</button>
								{#if !sender.is_default}
									<button
										class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
										type="button"
										onclick={() => setDefaultSender(sender)}
										disabled={mutatingSenderId === sender.id || verifyingSenderId === sender.id}
									>
										<IconStar class="h-4 w-4" />
										Set default
									</button>
								{/if}
								<button
									class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
									type="button"
									aria-expanded={editingSenderId === sender.id}
									aria-controls={editingSenderId === sender.id
										? `${uid}-edit-sender-${sender.id}`
										: undefined}
									onclick={() =>
										editingSenderId === sender.id ? cancelEditSender() : startEditSender(sender)}
									disabled={mutatingSenderId === sender.id}
								>
									<IconPencil class="h-4 w-4" />
									Edit
								</button>
								<button
									class="btn btn-sm preset-outlined-error-500 border-error-500 text-error-300 border-2"
									type="button"
									onclick={(event) => removeSender(sender, event)}
									disabled={mutatingSenderId === sender.id || verifyingSenderId === sender.id}
								>
									<IconTrash class="h-4 w-4" />
									Remove
								</button>
							{/snippet}
						</ManageCardHeader>
						{#if editingSenderId === sender.id}
							<div
								id="{uid}-edit-sender-{sender.id}"
								class="border-surface-700 bg-surface-950 grid gap-3 border p-3"
							>
								<div class="grid gap-3 sm:grid-cols-2">
									<div class="flex flex-col gap-1.5">
										<label for="{uid}-edit-from-name-{sender.id}" class={eyebrowLabelClass}>
											From name
										</label>
										<input
											id="{uid}-edit-from-name-{sender.id}"
											class={fieldControlClass}
											bind:value={editSenderForm.from_name}
											placeholder={group.name}
										/>
									</div>
									<div class="flex flex-col gap-1.5">
										<label for="{uid}-edit-reply-to-{sender.id}" class={eyebrowLabelClass}>
											Reply-to email
										</label>
										<input
											id="{uid}-edit-reply-to-{sender.id}"
											class="{fieldControlClass} font-mono"
											type="email"
											bind:value={editSenderForm.reply_to_email}
											placeholder={sender.from_email_address}
										/>
									</div>
								</div>
								<ManageActionRow>
									<button
										class="btn btn-sm preset-filled-primary-500"
										type="button"
										onclick={() => saveSenderEdit(sender.id)}
										disabled={mutatingSenderId === sender.id}
									>
										Save changes
									</button>
									<button
										class="btn btn-sm preset-outlined-surface-500 border-surface-500 text-surface-50 border-2"
										type="button"
										onclick={cancelEditSender}
										disabled={mutatingSenderId === sender.id}
									>
										Cancel
									</button>
								</ManageActionRow>
							</div>
						{/if}
						{#if sender.dns_records?.length}
							<details
								class="border-warning-500 bg-surface-950 border-2"
								open={!sender.ses_verified_for_sending}
							>
								<summary class="text-surface-50 cursor-pointer p-3 text-sm font-bold uppercase">
									DNS steps ({sender.dns_records.length})
								</summary>
								<div class="grid gap-2 px-3 pb-3">
									{#each sender.dns_records as record}
										<div
											class="border-surface-700 bg-surface-900 grid gap-2 border p-3 text-xs sm:grid-cols-[5rem_minmax(0,1fr)_auto] sm:items-start"
										>
											<span class="text-primary-500 font-mono font-bold">{record.type}</span>
											<div class="grid min-w-0 gap-1">
												<p class="text-surface-50 m-0 font-mono break-all">{record.name}</p>
												<p class="text-surface-300 m-0 font-mono break-all">{record.value}</p>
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
		</div>
		<LandmarkAside class="grid content-start gap-4" ariaLabelledby="email-sender-setup-title">
			<section
				class="border-surface-700 bg-surface-900 border-t-secondary-500 grid gap-4 border border-t-4 p-4 sm:p-5"
			>
				<h3
					id="email-sender-setup-title"
					class="text-surface-50! m-0 text-sm font-black tracking-wider uppercase"
				>
					What happens next?
				</h3>
				<ol class="m-0 flex flex-col gap-3 p-0 text-sm">
					<li class="flex items-start gap-3">
						<span
							class="border-surface-500 bg-surface-950 text-primary-500 flex h-6 w-6 shrink-0 items-center justify-center border font-mono text-xs font-bold"
							aria-hidden="true">1</span
						>
						<p class="text-surface-300 m-0 leading-snug">
							Add the sender name and email address your club members will recognize in their inbox.
						</p>
					</li>
					<li class="flex items-start gap-3">
						<span
							class="border-surface-500 bg-surface-950 text-primary-500 flex h-6 w-6 shrink-0 items-center justify-center border font-mono text-xs font-bold"
							aria-hidden="true">2</span
						>
						<p class="text-surface-300 m-0 leading-snug">
							Copy the generated DKIM and MAIL FROM DNS records into your domain registrar.
						</p>
					</li>
					<li class="flex items-start gap-3">
						<span
							class="border-surface-500 bg-surface-950 text-primary-500 flex h-6 w-6 shrink-0 items-center justify-center border font-mono text-xs font-bold"
							aria-hidden="true">3</span
						>
						<p class="text-surface-300 m-0 leading-snug">
							Click Verify to confirm DNS propagation and unlock club-wide newsletter delivery.
						</p>
					</li>
				</ol>
			</section>
			<section class="border-surface-700 bg-surface-900 grid gap-3 border p-4 sm:p-5">
				<h3 class="text-surface-50! m-0 text-xs font-bold tracking-[0.18em] uppercase">
					Website domains
				</h3>
				<p class="text-surface-300 m-0 text-sm leading-snug">
					Group owners manage website addresses, custom domain DNS, and domain orders in Presence
					Studio.
				</p>
				{#if canManageSiteDomains}
					<a
						class="btn preset-outlined-surface-500 border-surface-500 text-surface-50 w-fit max-w-full border-2"
						href={`/groups/${group.slug}/manage/presence?view=address`}
					>
						<IconExternalLink class="h-4 w-4 shrink-0" />
						<span>Website domains</span>
					</a>
				{/if}
			</section>
		</LandmarkAside>
	</TabPanelShell>
</div>

<ConfirmDialog
	bind:open={confirmDialogOpen}
	title={confirmDialogConfig.title}
	description={confirmDialogConfig.description}
	details={confirmDialogConfig.details}
	warning={confirmDialogConfig.warning}
	confirmLabel={confirmDialogConfig.confirmLabel}
	busyLabel={confirmDialogConfig.busyLabel}
	cancelLabel={confirmDialogConfig.cancelLabel}
	tone={confirmDialogConfig.tone}
	busy={busy || Boolean(mutatingSenderId)}
	returnFocusEl={confirmDialogConfig.returnFocusEl}
	onCancel={() => {
		confirmDialogOpen = false;
	}}
	onConfirm={confirmDialogConfig.onConfirm}
/>

<UnsavedNavigationDialog
	open={leaveConfirmOpen}
	title="Leave without saving draft?"
	description="You have unsaved changes to your email draft. If you leave now, your edits will be lost."
	confirmLabel="Leave studio"
	cancelLabel="Stay in studio"
	onConfirm={unsavedNavigationGuard.confirmLeave}
	onCancel={unsavedNavigationGuard.cancelLeave}
/>

<style>
	.email-subject-field:has(:focus-visible),
	.email-audience-pill:has(:focus-visible) {
		outline: 2px solid light-dark(var(--color-surface-950), var(--color-primary-500));
		outline-offset: 2px;
	}
</style>
