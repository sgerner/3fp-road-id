<script>
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconChevronUp from '@lucide/svelte/icons/chevron-up';
	import IconPlus from '@lucide/svelte/icons/plus';
	import IconTrash from '@lucide/svelte/icons/trash';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconSend from '@lucide/svelte/icons/send';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import Toggle from '#lib/components/ui/Toggle.svelte';
	import LiveStatusRegion from '#lib/components/ui/LiveStatusRegion.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import { tick, onMount, onDestroy, untrack } from 'svelte';
	import HostNotificationSettings from './HostNotificationSettings.svelte';
	import SignupQuestionsSection from './SignupQuestionsSection.svelte';
	import { ensureConfirmationBlock, removeConfirmationBlock } from './form-utils';
	import {
		buildVolunteerCommunicationsContextSnapshot,
		createVolunteerEmailComposer
	} from '#lib/volunteer/communications-ai';
	import {
		createPreviewContext,
		renderEmailBody,
		renderSubject,
		VOLUNTEER_MERGE_TAGS,
		getMergeTagExample
	} from '#lib/volunteer/merge-tags';
	import {
		computeTargetVolunteerCount,
		hasRecordedAttendanceFromCounts,
		isThankYouEmailType,
		resolveScheduledEmailTargetStatuses
	} from '#lib/volunteer/attendance-workflows';
	import { slide } from 'svelte/transition';

	/**
	 * @type {{
	 *   customQuestions?: any[],
	 *   showCustomQuestionsSection?: boolean,
	 *   showScheduledEmailsSection?: boolean,
	 *   showSectionHeaders?: boolean,
	 *   showHostNotifications?: boolean,
	 *   showSentHistory?: boolean,
	 *   showAiComposer?: boolean,
	 *   eventEmails?: any[],
	 *   eventDetails?: Record<string, any>,
	 *   opportunities?: any[],
	 *   fieldTypeOptions?: any[],
	 *   emailTypeOptions?: any[],
	 *   onAddQuestion?: () => any,
	 *   onRemoveQuestion?: (id: any) => any,
	 *   onUpdateQuestion?: (id: any, patch: Record<string, any>) => any,
	 *   onAddEmail?: () => any,
	 *   onRemoveEmail?: (id: any) => any,
	 *   onUpdateEmail?: (id: any, patch: Record<string, any>) => any,
	 *   onComposeEmail?: (id: any) => any,
	 *   onCancelEmailComposition?: (id: any) => any,
	 *   showImmediateEmailOption?: boolean,
	 *   volunteerCounts?: { total?: number, approved?: number, pending?: number, waitlisted?: number, checkedIn?: number, declined?: number, [key: string]: any },
	 *   onSendImmediateEmail?: (payload: any) => Promise<any>,
	 *   hostNotificationSettings?: { register?: boolean, cancel?: boolean } | null,
	 *   onHostNotificationChange?: any,
	 *   hostNotificationSaving?: boolean,
	 *   hostNotificationDisabled?: boolean,
	 *   onImmediateDraftDirtyChange?: ((dirty: boolean) => void) | null,
	 *   manageBeforeUnload?: boolean
	 * }}
	 */
	let {
		customQuestions = [],
		showCustomQuestionsSection = true,
		showScheduledEmailsSection = true,
		showSectionHeaders = true,
		showHostNotifications = false,
		showSentHistory = false,
		showAiComposer = false,
		eventEmails = [],
		eventDetails = {},
		opportunities = [],
		fieldTypeOptions = [],
		emailTypeOptions = [],
		onAddQuestion = () => {},
		onRemoveQuestion = () => {},
		onUpdateQuestion = () => {},
		onAddEmail = () => {},
		onRemoveEmail = () => {},
		onUpdateEmail = () => {},
		onComposeEmail = () => {},
		onCancelEmailComposition = () => {},
		showImmediateEmailOption = false,
		volunteerCounts = {
			total: 0,
			approved: 0,
			pending: 0,
			waitlisted: 0,
			checkedIn: 0,
			declined: 0
		},
		onSendImmediateEmail = async () => {},
		hostNotificationSettings = { register: true, cancel: true },
		onHostNotificationChange = () => {},
		hostNotificationSaving = false,
		hostNotificationDisabled = false,
		onImmediateDraftDirtyChange = null,
		manageBeforeUnload = true
	} = $props();

	let targetStatuses = $state(['approved']);
	const targetVolunteerCount = $derived(
		computeTargetVolunteerCount(targetStatuses, volunteerCounts)
	);
	const hasScheduledRecipients = $derived(
		Boolean(volunteerCounts.approved || volunteerCounts.checkedIn)
	);

	function formatEmailType(type) {
		if (type === 'thankyou' || type === 'thank_you') {
			return 'Thank You';
		}
		if (type === 'follow_up') {
			return 'Follow Up';
		}
		if (type) {
			return type.charAt(0).toUpperCase() + type.slice(1);
		}
		return '';
	}

	function formatSentTimestamp(timestamp) {
		if (!timestamp) return '';
		try {
			const date = new Date(timestamp);
			if (Number.isNaN(date.getTime())) return String(timestamp);
			return new Intl.DateTimeFormat(undefined, {
				dateStyle: 'medium',
				timeStyle: 'short'
			}).format(date);
		} catch (error) {
			console.warn('Unable to format sent timestamp', error);
			return String(timestamp);
		}
	}

	/** @type {Record<string, string>} */
	let timingHoursDrafts = $state({});
	/** @type {Record<string, 'before' | 'after'>} */
	let timingDirectionDrafts = $state({});

	/** @param {any} minutes @returns {{ hours: number, direction: 'before' | 'after' }} */
	function getEmailTiming(minutes) {
		const value = Number(minutes);
		if (!Number.isFinite(value) || value === 0) {
			return { hours: 0, direction: 'before' };
		}
		return {
			hours: Math.abs(value) / 60,
			direction: value >= 0 ? 'before' : 'after'
		};
	}

	function handleTimingChange(id, { hours, direction }) {
		const parsedHours = Number(hours);
		const numericHours = Number.isFinite(parsedHours) && parsedHours >= 0 ? parsedHours : 0;
		const safeDirection = direction === 'after' ? 'after' : 'before';
		const rawMinutes = numericHours * 60 * (safeDirection === 'before' ? 1 : -1);
		const minutes = rawMinutes === 0 ? 0 : rawMinutes;
		onUpdateEmail(id, { sendOffsetMinutes: minutes });
	}

	/** @param {any} id @param {string} rawValue @param {'before' | 'after'} direction */
	function handleTimingHoursInput(id, rawValue, direction) {
		const key = String(id);
		timingHoursDrafts = { ...timingHoursDrafts, [key]: rawValue };
		const trimmed = rawValue.trim();
		if (!trimmed) return;
		const parsedHours = Number(trimmed);
		if (!Number.isFinite(parsedHours) || parsedHours < 0) return;
		if (parsedHours === 0) {
			timingDirectionDrafts = { ...timingDirectionDrafts, [key]: direction };
		} else if (key in timingDirectionDrafts) {
			const nextDirections = { ...timingDirectionDrafts };
			delete nextDirections[key];
			timingDirectionDrafts = nextDirections;
		}
		handleTimingChange(id, { hours: parsedHours, direction });
	}

	/** @param {any} id @param {number} fallbackHours @param {HTMLInputElement} [inputEl] */
	function handleTimingHoursBlur(id, fallbackHours, inputEl) {
		const key = String(id);
		if (key in timingHoursDrafts) {
			const nextDrafts = { ...timingHoursDrafts };
			delete nextDrafts[key];
			timingHoursDrafts = nextDrafts;
		}
		if (fallbackHours > 0 && key in timingDirectionDrafts) {
			const nextDirections = { ...timingDirectionDrafts };
			delete nextDirections[key];
			timingDirectionDrafts = nextDirections;
		}
		if (inputEl && inputEl.value !== String(fallbackHours)) {
			inputEl.value = String(fallbackHours);
		}
	}

	/** @param {any} id @param {string} rawDirection @param {number} currentHours */
	function handleTimingDirectionChange(id, rawDirection, currentHours) {
		const key = String(id);
		/** @type {'before' | 'after'} */
		const safeDirection = rawDirection === 'after' ? 'after' : 'before';
		const draftValue = timingHoursDrafts[key];
		if (draftValue !== undefined) {
			const trimmed = draftValue.trim();
			const parsedDraft = trimmed ? Number(trimmed) : Number.NaN;
			if (!trimmed || !Number.isFinite(parsedDraft) || parsedDraft < 0) {
				timingDirectionDrafts = { ...timingDirectionDrafts, [key]: safeDirection };
				return;
			}
			if (parsedDraft === 0) {
				timingDirectionDrafts = { ...timingDirectionDrafts, [key]: safeDirection };
			} else if (key in timingDirectionDrafts) {
				const nextDirections = { ...timingDirectionDrafts };
				delete nextDirections[key];
				timingDirectionDrafts = nextDirections;
			}
			handleTimingChange(id, { hours: parsedDraft, direction: safeDirection });
			return;
		}
		if (currentHours === 0) {
			timingDirectionDrafts = { ...timingDirectionDrafts, [key]: safeDirection };
		} else if (key in timingDirectionDrafts) {
			const nextDirections = { ...timingDirectionDrafts };
			delete nextDirections[key];
			timingDirectionDrafts = nextDirections;
		}
		handleTimingChange(id, { hours: currentHours, direction: safeDirection });
	}

	/** @param {Record<string, any>} email @param {string} val */
	function handleEmailTypeChange(email, val) {
		if (!val) return;
		/** @type {Record<string, any>} */
		const patch = { emailType: val };
		if (val !== 'reminder' && email.requireConfirmation) {
			patch.requireConfirmation = false;
			patch.body = removeConfirmationBlock(email.body ?? '');
		}
		onUpdateEmail(email.id, patch);
		resetSendNowFeedback(email.id);
	}

	function handleConfirmationChange(event, email) {
		const { checked } = event.currentTarget;
		let body = email.body || '';
		if (checked) {
			body = ensureConfirmationBlock(body);
		} else {
			body = removeConfirmationBlock(body);
		}

		onUpdateEmail(email.id, { requireConfirmation: checked, body });
		resetSendNowFeedback(email.id);
	}

	const previewOrigin =
		typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';

	/** @type {Map<string, HTMLButtonElement>} */
	const emailRemoveButtonEls = new Map();
	/** @type {HTMLButtonElement | null} */
	let headerAddEmailButtonEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let footerAddEmailButtonEl = $state(null);

	/**
	 * @param {HTMLButtonElement} node
	 * @param {any} emailId
	 */
	function registerEmailRemoveButton(node, emailId) {
		let currentKey = String(emailId);
		emailRemoveButtonEls.set(currentKey, node);
		return {
			/** @param {any} nextEmailId */
			update(nextEmailId) {
				const resolvedKey = String(nextEmailId);
				if (resolvedKey !== currentKey) {
					if (emailRemoveButtonEls.get(currentKey) === node) {
						emailRemoveButtonEls.delete(currentKey);
					}
					currentKey = resolvedKey;
					emailRemoveButtonEls.set(currentKey, node);
				}
			},
			destroy() {
				if (emailRemoveButtonEls.get(currentKey) === node) {
					emailRemoveButtonEls.delete(currentKey);
				}
			}
		};
	}

	/**
	 * @param {any} emailId
	 */
	async function handleRemoveEmail(emailId) {
		const previousRemovableIds = scheduledEmails
			.filter((email) => !email?.lastSentAt)
			.map((email) => String(email.id));
		const removedKey = String(emailId);
		const removedIndex = previousRemovableIds.indexOf(removedKey);

		await onRemoveEmail(emailId);
		await tick();

		if (scheduledEmails.some((email) => String(email.id) === removedKey)) {
			return;
		}

		const remainingRemovableIds = scheduledEmails
			.filter((email) => !email?.lastSentAt)
			.map((email) => String(email.id));

		if (remainingRemovableIds.length > 0) {
			const nextIndex =
				removedIndex >= 0 ? Math.min(removedIndex, remainingRemovableIds.length - 1) : 0;
			const targetBtn = emailRemoveButtonEls.get(remainingRemovableIds[nextIndex]);
			if (targetBtn?.isConnected) {
				targetBtn.focus({ preventScroll: true });
				return;
			}
		}

		const addEmailBtn = headerAddEmailButtonEl?.isConnected
			? headerAddEmailButtonEl
			: footerAddEmailButtonEl;
		if (addEmailBtn?.isConnected) {
			addEmailBtn.focus({ preventScroll: true });
		}
	}

	async function handleAddEmail() {
		const previousIds = new Set(scheduledEmails?.map((e) => e.id) || []);
		onAddEmail();
		// Allow time for parent state to update, prop to re-cascade, and DOM to render
		setTimeout(() => {
			const newEmail = scheduledEmails?.find((e) => !previousIds.has(e.id));
			if (newEmail) {
				const el = document.getElementById(`email-card-${newEmail.id}`);
				if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
			}
		}, 50);
	}

	/** @type {HTMLInputElement | HTMLTextAreaElement | null} */
	let activeInput = null;
	/** @type {any} */
	let activeEmailId = null;
	/** @type {'subject' | 'body' | null} */
	let activeFieldType = null;
	/** @type {'immediate' | 'scheduled' | null} */
	let activeComposerMode = null;
	let immediateEmail = $state({ subject: '', body: '', requireConfirmation: false });
	let immediateEmailSending = $state(false);
	let immediateEmailError = $state('');
	let immediateEmailSuccess = $state('');
	let immediateEmailWarning = $state('');
	let immediateAiOpen = $state(false);
	let immediateAiPrompt = $state('');
	let immediateAiLoading = $state(false);
	let immediateAiError = $state('');
	/** @type {Record<string, { sending?: boolean, error?: string, success?: string, warning?: string }>} */
	let sendNowFeedback = $state({});

	const composeImmediateWithAi = createVolunteerEmailComposer({
		getEmails: () => [
			{
				id: 'immediate',
				emailType: 'immediate update',
				subject: immediateEmail.subject,
				body: immediateEmail.body,
				aiPrompt: immediateAiPrompt
			}
		],
		updateEmailTemplate: (_id, patch) => {
			if ('subject' in patch || 'body' in patch) {
				resetImmediateFeedback();
				immediateEmail = {
					...immediateEmail,
					...(patch.subject !== undefined ? { subject: patch.subject } : {}),
					...(patch.body !== undefined ? { body: patch.body } : {})
				};
			}
			if ('aiPrompt' in patch) immediateAiPrompt = patch.aiPrompt;
			if ('aiComposerOpen' in patch) immediateAiOpen = patch.aiComposerOpen;
			if ('aiLoading' in patch) immediateAiLoading = patch.aiLoading;
			if ('aiError' in patch) immediateAiError = patch.aiError;
		},
		buildContextSnapshot: () =>
			buildVolunteerCommunicationsContextSnapshot({
				eventDetails,
				opportunities,
				customQuestions,
				eventEmails,
				mergeTags: VOLUNTEER_MERGE_TAGS
			}),
		mergeTags: VOLUNTEER_MERGE_TAGS
	});
	/** @type {Record<string, boolean>} */
	let openMergePreviews = $state({});
	let liveSuccessMessage = $state('');
	let liveSuccessSeq = $state(0);
	/** @type {Record<string, boolean>} */
	let openSentEmails = $state({});
	let immediateValuesInitialised = false;
	let lastImmediateSubject = '';
	let lastImmediateBody = '';
	const markdownHints = ['**bold**', '_italic_', '`inline code`', '[links](https://example.org)'];
	const BEFORE_UNLOAD_MESSAGE =
		'You drafted an immediate email that has not been sent. Are you sure you want to leave?';
	const HISTORY_WARNING_SUFFIX =
		'Sent History could not be updated. Do not resend unless you intend to email volunteers again.';
	const PARTIAL_DELIVERY_WARNING =
		'Some recipients already received this email. Do not resend the full list unless you intend to email those volunteers again.';

	const previewContext = $derived(
		createPreviewContext({ eventDetails, opportunities, origin: previewOrigin })
	);
	const mergeTagPreviews = $derived(
		VOLUNTEER_MERGE_TAGS.map((tag) => ({
			...tag,
			exampleHtml: getMergeTagExample(tag.token, previewContext, 'html'),
			exampleText: getMergeTagExample(tag.token, previewContext, 'text')
		}))
	);
	const immediateBodyPreview = $derived(renderEmailBody(immediateEmail.body ?? '', previewContext));
	const immediateSubjectPreview = $derived(
		renderSubject(immediateEmail.subject ?? '', previewContext)
	);
	const immediateFeedback = $derived({
		sending: immediateEmailSending,
		error: immediateEmailError,
		success: immediateEmailSuccess,
		warning: immediateEmailWarning
	});

	$effect(() => {
		const nextSubject = immediateEmail.subject ?? '';
		const nextBody = immediateEmail.body ?? '';
		if (immediateValuesInitialised) {
			if (nextSubject !== lastImmediateSubject || nextBody !== lastImmediateBody) {
				untrack(() => resetImmediateFeedback());
			}
		} else {
			immediateValuesInitialised = true;
		}
		lastImmediateSubject = nextSubject;
		lastImmediateBody = nextBody;
	});

	function buildBodyPreview(email) {
		return renderEmailBody(email.body ?? '', previewContext);
	}

	function buildSubjectPreview(email) {
		return renderSubject(email.subject ?? '', previewContext);
	}

	function truncateSubject(value, maxLength = 80) {
		const text = (value ?? '').trim();
		if (!text) return 'No subject';
		if (text.length <= maxLength) return text;
		return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
	}

	function compareSentEmail(a, b) {
		const aTime = new Date(a?.lastSentAt ?? a?.last_sent_at ?? 0).getTime();
		const bTime = new Date(b?.lastSentAt ?? b?.last_sent_at ?? 0).getTime();
		return bTime - aTime;
	}

	function getSentEmailKey(email) {
		if (!email) return '';
		if (email.id) return String(email.id);
		const sentAt = email.lastSentAt ?? email.last_sent_at;
		if (sentAt) return `sent:${sentAt}`;
		return `sent:${email.subject ?? Math.random()}`;
	}

	function isScheduledEmail(email) {
		if (!email) return false;
		if (email.emailType === 'immediate') return false;
		if (email.isActive === false) return false;
		if (email.is_active === false) return false;
		return !(email.lastSentAt || email.last_sent_at);
	}

	function toggleSentEmail(key) {
		if (!key) return;
		openSentEmails[key] = !openSentEmails[key];
	}

	/** @param {'immediate' | 'scheduled'} mode @param {any} emailId @param {'subject' | 'body'} field @param {HTMLInputElement | HTMLTextAreaElement} element */
	function setActiveEditor(mode, emailId, field, element) {
		activeComposerMode = mode;
		activeEmailId = emailId;
		activeFieldType = field;
		activeInput = element;
	}

	function clearActiveEditor(element) {
		if (activeInput === element) {
			activeInput = null;
			activeEmailId = null;
			activeFieldType = null;
			activeComposerMode = null;
		}
	}

	function getTimingModeFromMinutes(minutes) {
		if (!Number.isFinite(minutes)) return 'now';
		if (minutes === 0) return 'now';
		return minutes > 0 ? 'before' : 'after';
	}

	function setSendNowFeedback(id, patch) {
		const current = sendNowFeedback[id] ?? {};
		sendNowFeedback = {
			...sendNowFeedback,
			[id]: { ...current, ...patch }
		};
	}

	function resetSendNowFeedback(id) {
		if (!id || !sendNowFeedback[id]) return;
		sendNowFeedback = {
			...sendNowFeedback,
			[id]: { sending: false, error: '', success: '', warning: '' }
		};
	}

	function resetImmediateFeedback() {
		immediateEmailError = '';
		immediateEmailSuccess = '';
		immediateEmailWarning = '';
	}

	function clearImmediateDraft() {
		composeImmediateWithAi.cancel?.('immediate');
		const clearedEmail = { subject: '', body: '', requireConfirmation: false };
		immediateValuesInitialised = false;
		lastImmediateSubject = clearedEmail.subject;
		lastImmediateBody = clearedEmail.body;
		immediateEmail = clearedEmail;
		immediateAiPrompt = '';
		immediateAiOpen = false;
		immediateAiLoading = false;
		immediateAiError = '';
	}

	/**
	 * @param {any} value
	 * @returns {number}
	 */
	function toPositiveCount(value) {
		const numeric = Number(value ?? 0);
		return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
	}

	/** @param {boolean} immediate @param {string} key @param {string} [sentAt] */
	function reconcileSentDraft(immediate, key, sentAt) {
		if (immediate) {
			clearImmediateDraft();
			return;
		}
		onCancelEmailComposition?.(key);
		onUpdateEmail(key, {
			lastSentAt: sentAt || new Date().toISOString(),
			aiPrompt: '',
			aiComposerOpen: false,
			aiLoading: false,
			aiError: ''
		});
	}

	/** @param {boolean} immediate @param {any} email @param {boolean} open */
	function setAiComposerOpen(immediate, email, open) {
		if (immediate) {
			immediateAiOpen = open;
			immediateAiError = '';
		} else {
			onUpdateEmail(email.id, { aiComposerOpen: open, aiError: '' });
		}
	}

	/** @param {'immediate' | 'scheduled'} mode @param {any} emailId @param {'subject' | 'body'} field @param {string} value @param {boolean} [resetFeedback] */
	function updateComposerField(mode, emailId, field, value, resetFeedback = false) {
		if (mode === 'immediate') {
			resetImmediateFeedback();
			immediateEmail = { ...immediateEmail, [field]: value };
			return;
		}
		onUpdateEmail(emailId, { [field]: value });
		if (resetFeedback) resetSendNowFeedback(emailId);
	}

	/** @param {Event} event @param {'immediate' | 'scheduled'} mode @param {any} emailId @param {'subject' | 'body'} field @param {boolean} [restoreSelection] */
	async function handleEmailInput(event, mode, emailId, field, restoreSelection = false) {
		const target = event.currentTarget;
		if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
		const { selectionStart, selectionEnd, value } = target;
		updateComposerField(mode, emailId, field, value, true);
		if (!restoreSelection) return;
		await tick();
		if (document.activeElement === target && selectionStart !== null && selectionEnd !== null) {
			try {
				target.setSelectionRange(selectionStart, selectionEnd);
			} catch (error) {
				console.warn('Unable to restore cursor', error);
			}
		}
	}

	async function insertMergeTag(token) {
		if (!token || !activeInput) return;
		const target = activeInput;
		const start = target.selectionStart ?? target.value.length;
		const end = target.selectionEnd ?? start;
		const nextValue = `${target.value.slice(0, start)}${token}${target.value.slice(end)}`;
		target.value = nextValue;
		if (activeComposerMode && activeFieldType) {
			updateComposerField(activeComposerMode, activeEmailId, activeFieldType, nextValue);
		}
		const cursor = start + token.length;
		await tick();
		try {
			target.setSelectionRange(cursor, cursor);
			target.focus();
		} catch (error) {
			console.warn('Unable to set cursor after merge tag insert', error);
		}
	}

	function insertBodyTag(emailId, token, immediate = false) {
		if (typeof document === 'undefined') return;
		const element = document.getElementById(
			immediate ? 'immediate-email-body' : `email-body-${emailId}`
		);
		if (!(element instanceof HTMLTextAreaElement)) return;
		const hadFocus = document.activeElement === element;
		setActiveEditor(
			immediate ? 'immediate' : 'scheduled',
			immediate ? 'immediate' : emailId,
			'body',
			element
		);
		element.focus();
		if (!hadFocus) {
			const cursor = element.value.length;
			try {
				element.setSelectionRange(cursor, cursor);
			} catch (error) {
				console.warn('Unable to set cursor for merge tag insert', error);
			}
		}
		insertMergeTag(token);
	}

	const TARGET_STATUS_LABELS = [
		{ value: 'approved', label: 'Approved' },
		{ value: 'checked_in', label: 'Checked In' },
		{ value: 'pending', label: 'Pending' },
		{ value: 'waitlisted', label: 'Waitlisted' },
		{ value: 'declined', label: 'Declined' }
	];

	/**
	 * @typedef {{
	 *   immediate: boolean;
	 *   key: string;
	 *   payload: Record<string, any>;
	 *   noun: string;
	 *   recipientCount: number;
	 *   audienceLabel: string;
	 *   subject: string;
	 *   overridesSchedule: boolean;
	 *   thankYouCheckedInOnly: boolean;
	 *   historyMsg: string;
	 * }} PendingBroadcastSend
	 */

	let broadcastConfirmOpen = $state(false);
	/** @type {PendingBroadcastSend | null} */
	let pendingBroadcastSend = $state(null);
	/** @type {HTMLElement | null} */
	let broadcastConfirmReturnFocusEl = $state(null);

	const broadcastConfirmBusy = $derived.by(() => {
		if (!pendingBroadcastSend) return false;
		if (pendingBroadcastSend.immediate) return immediateEmailSending;
		return Boolean(sendNowFeedback[pendingBroadcastSend.key]?.sending);
	});

	const broadcastConfirmTitle = $derived(
		pendingBroadcastSend?.overridesSchedule
			? 'Send scheduled email immediately?'
			: 'Send volunteer email now?'
	);

	const broadcastConfirmDescription = $derived.by(() => {
		if (!pendingBroadcastSend) return '';
		const { recipientCount, noun, overridesSchedule } = pendingBroadcastSend;
		const recipientText = `${recipientCount.toLocaleString()} ${noun}${recipientCount === 1 ? '' : 's'}`;
		return overridesSchedule
			? `Send this scheduled email to ${recipientText} right now?`
			: `Send this email to ${recipientText} now?`;
	});

	/** @type {Array<{ label: string; value: string }>} */
	const broadcastConfirmDetails = $derived.by(() => {
		if (!pendingBroadcastSend) return [];
		const { recipientCount, noun, audienceLabel, subject, overridesSchedule } =
			pendingBroadcastSend;
		const items = [
			{
				label: 'Recipients',
				value: `${recipientCount.toLocaleString()} ${noun}${recipientCount === 1 ? '' : 's'}`
			},
			{
				label: 'Audience',
				value: audienceLabel
			},
			{
				label: 'Subject',
				value: subject
			}
		];
		if (overridesSchedule) {
			items.push({
				label: 'Schedule',
				value: 'Immediate delivery overrides the scheduled send time'
			});
		}
		return items;
	});

	const broadcastConfirmWarning = $derived(
		pendingBroadcastSend?.overridesSchedule
			? 'Immediate delivery overrides the scheduled send time and cannot be unsent once delivered.'
			: 'This email will be delivered immediately and cannot be unsent.'
	);

	/**
	 * @param {string[]} statuses
	 */
	function formatImmediateAudienceLabel(statuses) {
		const selected = new Set(statuses);
		const labels = TARGET_STATUS_LABELS.filter((item) => selected.has(item.value)).map(
			(item) => item.label
		);
		return labels.length > 0 ? labels.join(', ') : 'Selected volunteers';
	}

	/**
	 * @param {boolean} immediate
	 * @param {string} key
	 * @param {Record<string, any>} patch
	 */
	function applyBroadcastFeedback(immediate, key, patch) {
		if ('success' in patch && patch.success) {
			liveSuccessMessage = patch.success;
			liveSuccessSeq += 1;
		}
		if (immediate) {
			if ('sending' in patch) immediateEmailSending = Boolean(patch.sending);
			if ('error' in patch) immediateEmailError = patch.error ?? '';
			if ('success' in patch) immediateEmailSuccess = patch.success ?? '';
			if ('warning' in patch) immediateEmailWarning = patch.warning ?? '';
		} else {
			setSendNowFeedback(key, patch);
		}
	}

	/**
	 * Validates broadcast fields and opens ConfirmDialog before sending.
	 * @param {'immediate' | 'scheduled'} mode
	 * @param {any} email
	 * @param {boolean} hasRecipients
	 * @param {string} [timingMode]
	 * @param {Event | null} [event]
	 */
	function sendComposerEmailNow(mode, email, hasRecipients, timingMode = 'now', event = null) {
		const immediate = mode === 'immediate';
		const key = email?.id ?? '';
		if (!immediate && !key) return;
		if (immediate) resetImmediateFeedback();
		else setSendNowFeedback(key, { sending: false, error: '', success: '', warning: '' });

		const draft = immediate ? immediateEmail : email;
		const scheduledEmailType = !immediate ? (email?.emailType ?? email?.email_type ?? '') : '';
		const hasRecordedAttendance = hasRecordedAttendanceFromCounts(volunteerCounts);
		const scheduledTargetStatuses = !immediate
			? resolveScheduledEmailTargetStatuses(scheduledEmailType, {
					hasAttendance: hasRecordedAttendance
				})
			: [];
		const thankYouCheckedInOnly =
			!immediate && isThankYouEmailType(scheduledEmailType) && hasRecordedAttendance;
		const effectiveHasRecipients = thankYouCheckedInOnly
			? Boolean(volunteerCounts.checkedIn)
			: hasRecipients;
		const recipientError = effectiveHasRecipients
			? ''
			: immediate
				? 'No volunteers match your selected statuses.'
				: thankYouCheckedInOnly
					? 'No checked-in volunteers are ready to email yet.'
					: 'No approved volunteers are ready to email yet.';
		const subjectError = draft.subject?.trim() ? '' : 'Subject is required before sending.';
		let bodyToSend = draft.body ?? '';
		let validationError = immediate ? subjectError : recipientError || subjectError;
		if (!validationError) {
			if (!immediate && email.requireConfirmation) {
				bodyToSend = ensureConfirmationBlock(bodyToSend);
				if (bodyToSend !== (email.body ?? '')) onUpdateEmail(key, { body: bodyToSend });
			}
			validationError = bodyToSend.trim()
				? immediate
					? recipientError
					: ''
				: 'Body is required before sending.';
		}
		if (validationError) {
			applyBroadcastFeedback(immediate, key, { error: validationError });
			return;
		}

		const noun = immediate
			? 'volunteer'
			: thankYouCheckedInOnly
				? 'checked-in volunteer'
				: 'approved volunteer';
		const recipientCount = immediate
			? targetVolunteerCount
			: thankYouCheckedInOnly
				? volunteerCounts.checkedIn || 0
				: Math.max(volunteerCounts.approved || 0, volunteerCounts.checkedIn || 0);
		const audienceLabel = immediate
			? formatImmediateAudienceLabel(targetStatuses)
			: thankYouCheckedInOnly
				? 'Checked-in volunteers'
				: 'Approved volunteers';
		const historyMsg = `The email was delivered${immediate ? ' to recipients' : ''}, but ${HISTORY_WARNING_SUFFIX}`;

		const triggerEl =
			event?.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;

		broadcastConfirmReturnFocusEl = triggerEl;
		pendingBroadcastSend = {
			immediate,
			key,
			payload: immediate
				? { ...immediateEmail, targetStatuses: [...targetStatuses] }
				: {
						subject: email.subject,
						body: bodyToSend,
						requireConfirmation: email.requireConfirmation,
						emailId: key,
						emailType: scheduledEmailType,
						sendOffsetMinutes: email.sendOffsetMinutes ?? email.send_offset_minutes ?? null,
						targetStatuses: scheduledTargetStatuses
					},
			noun,
			recipientCount,
			audienceLabel,
			subject: String(draft.subject || '').trim(),
			overridesSchedule: !immediate && timingMode !== 'now',
			thankYouCheckedInOnly,
			historyMsg
		};
		broadcastConfirmOpen = true;
	}

	function cancelBroadcastEmailSend() {
		if (broadcastConfirmBusy) return;
		broadcastConfirmOpen = false;
		pendingBroadcastSend = null;
	}

	async function confirmBroadcastEmailSend() {
		const pending = pendingBroadcastSend;
		if (!pending) return;
		const { immediate, key, payload, noun, recipientCount, historyMsg } = pending;
		applyBroadcastFeedback(immediate, key, { sending: true });
		try {
			const result = await onSendImmediateEmail(payload);
			const sentCount = result?.sentCount ?? recipientCount;
			const skippedCount = toPositiveCount(result?.skippedAlreadyDeliveredCount);
			reconcileSentDraft(immediate, key, result?.lastSentAt);
			const warning =
				result?.warning ||
				result?.historyWarning ||
				(result?.historyRecorded === false ? historyMsg : '');
			const success =
				result?.reconciledExistingDelivery && skippedCount > 0
					? `Sent History updated without resending to ${skippedCount} ${noun}${skippedCount === 1 ? '' : 's'}.`
					: `Email sent to ${sentCount} ${noun}${sentCount === 1 ? '' : 's'}.`;
			applyBroadcastFeedback(immediate, key, {
				success,
				...(warning ? { warning } : {})
			});
		} catch (error) {
			const errObj = /** @type {any} */ (error);
			const message = errObj?.message || 'Unable to send the volunteer email right now.';
			const delivered = toPositiveCount(errObj?.sentCount);
			const skipped = toPositiveCount(errObj?.skippedAlreadyDeliveredCount);
			if (delivered > 0 || skipped > 0) {
				reconcileSentDraft(immediate, key, errObj?.lastSentAt);
				const warning =
					errObj?.warning ||
					errObj?.historyWarning ||
					(errObj?.historyRecorded === false ? historyMsg : PARTIAL_DELIVERY_WARNING);
				const success =
					delivered > 0
						? `Email sent to ${delivered} ${noun}${delivered === 1 ? '' : 's'}.`
						: `Skipped ${skipped} ${noun}${skipped === 1 ? '' : 's'} who already received this email.`;
				applyBroadcastFeedback(immediate, key, {
					success,
					error: message,
					warning
				});
			} else if (errObj?.emailDelivered === true || /email was sent/i.test(message)) {
				reconcileSentDraft(immediate, key, errObj?.lastSentAt);
				applyBroadcastFeedback(immediate, key, {
					success: 'Email sent to recipients.',
					warning: errObj?.warning || errObj?.historyWarning || historyMsg
				});
			} else {
				applyBroadcastFeedback(immediate, key, { error: message });
			}
		} finally {
			applyBroadcastFeedback(immediate, key, { sending: false });
			pendingBroadcastSend = null;
		}
	}

	function getMergePreviewKey(scope, token) {
		return `${scope ?? 'global'}:${token}`;
	}
	function sanitizeDomIdSegment(value, fallback) {
		const sanitized = String(value ?? '')
			.replace(/[^a-zA-Z0-9_-]+/g, '-')
			.replace(/^-+|-+$/g, '');
		return sanitized || fallback;
	}
	function getMergePreviewPanelId(scope, token) {
		const safeScope = sanitizeDomIdSegment(scope ?? 'global', 'global');
		const safeToken = sanitizeDomIdSegment(token, 'tag');
		return `merge-tag-preview-${safeScope}-${safeToken}`;
	}
	function getAiComposerPanelId(mode, email) {
		if (mode === 'immediate') return 'ai-composer-drawer-immediate';
		return `ai-composer-drawer-scheduled-${sanitizeDomIdSegment(email?.id, 'email')}`;
	}
	function getSentEmailPanelId(historyKey) {
		return `sent-email-history-panel-${sanitizeDomIdSegment(historyKey, 'item')}`;
	}
	function toggleMergePreview(scope, token) {
		if (!token) return;
		const key = getMergePreviewKey(scope, token);
		openMergePreviews[key] = !openMergePreviews[key];
	}

	const scheduledEmails = $derived(
		Array.isArray(eventEmails) ? eventEmails.filter((email) => isScheduledEmail(email)) : []
	);
	const scheduledEmailIds = $derived(
		new Set(scheduledEmails.map((email) => String(email?.id ?? '')))
	);
	const reconciledScheduledFeedback = $derived(
		Object.entries(sendNowFeedback).filter(
			([id, fb]) => !scheduledEmailIds.has(id) && Boolean(fb?.error || fb?.success || fb?.warning)
		)
	);

	const sentEmailHistory = $derived(
		Array.isArray(eventEmails)
			? [...eventEmails]
					.filter((email) => Boolean(email?.lastSentAt || email?.last_sent_at))
					.sort(compareSentEmail)
			: []
	);

	const immediateDraftDirty = $derived(
		showImmediateEmailOption &&
			!immediateEmailSending &&
			!immediateEmailSuccess &&
			!immediateEmailWarning &&
			Boolean((immediateEmail.subject ?? '').trim() || (immediateEmail.body ?? '').trim())
	);
	const warnBeforeUnload = $derived(immediateDraftDirty);

	$effect(() => {
		onImmediateDraftDirtyChange?.(immediateDraftDirty);
	});

	function makePreviewHtmlNonInteractive(html) {
		if (typeof html !== 'string' || !html) return '';
		return html.replace(/<a\b([^>]*)>/gi, (_match, attrs) => {
			const withoutTabindex = attrs.replace(/\s+tabindex\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
			return `<a${withoutTabindex} tabindex="-1">`;
		});
	}

	onMount(() => {
		if (!manageBeforeUnload || typeof window === 'undefined') return;
		const handleBeforeUnload = (event) => {
			if (!warnBeforeUnload) return;
			event.preventDefault();
			event.returnValue = BEFORE_UNLOAD_MESSAGE;
			return BEFORE_UNLOAD_MESSAGE;
		};
		window.addEventListener('beforeunload', handleBeforeUnload);
		return () => {
			window.removeEventListener('beforeunload', handleBeforeUnload);
		};
	});

	onDestroy(() => {
		onImmediateDraftDirtyChange?.(false);
		composeImmediateWithAi.cancelAll?.();
	});
</script>

<div class="min-w-0 space-y-10">
	<!-- ── Host Notifications ── -->
	{#if showHostNotifications}
		<section class="space-y-3">
			<h2 class="card preset-tonal-tertiary px-4 py-2 !text-left text-lg font-bold">
				Host Notifications
			</h2>
			<div class="overflow-hidden">
				<HostNotificationSettings
					value={hostNotificationSettings}
					onChange={onHostNotificationChange}
					disabled={hostNotificationDisabled}
					saving={hostNotificationSaving}
				/>
			</div>
		</section>
	{/if}

	<!-- ── Custom Intake Questions ── -->
	{#if showCustomQuestionsSection}
		<section class="space-y-4">
			<SignupQuestionsSection
				{customQuestions}
				{opportunities}
				{fieldTypeOptions}
				showHeader={showSectionHeaders}
				{onAddQuestion}
				{onRemoveQuestion}
				{onUpdateQuestion}
			/>
		</section>
	{/if}

	<!-- ── Sent Email History ── -->
	{#if showSentHistory && sentEmailHistory.length > 0}
		<section class="space-y-3">
			<h2 class="text-surface-950-50 text-base font-bold">Sent History</h2>

			<ul class="space-y-3">
				{#each sentEmailHistory as historyEmail (getSentEmailKey(historyEmail))}
					{@const historyKey = getSentEmailKey(historyEmail)}
					{@const historyOpen = Boolean(openSentEmails[historyKey])}
					{@const historyPanelId = getSentEmailPanelId(historyKey)}
					{@const historySubject = buildSubjectPreview(historyEmail)}
					{@const historyBody = buildBodyPreview(historyEmail)}
					<li
						class="even:bg-secondary-500/10 border-primary-500/30 odd:bg-surface-50-950/70 max-w-full min-w-0 border"
					>
						<button
							type="button"
							class="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
							aria-expanded={historyOpen}
							aria-controls={historyOpen ? historyPanelId : undefined}
							onclick={() => {
								toggleSentEmail(historyKey);
							}}
						>
							<div class="min-w-0 space-y-1">
								<p class="text-surface-900-100 truncate text-sm font-semibold">
									{truncateSubject(historySubject || historyEmail.subject || 'No subject')}
								</p>
								<p class="text-surface-700-300 text-xs">
									{formatSentTimestamp(historyEmail.lastSentAt ?? historyEmail.last_sent_at)}
								</p>
							</div>
							{#if historyOpen}
								<IconChevronUp class="text-surface-600-400 h-4 w-4 flex-shrink-0" />
							{:else}
								<IconChevronDown class="text-surface-600-400 h-4 w-4 flex-shrink-0" />
							{/if}
						</button>
						{#if historyOpen}
							<div
								id={historyPanelId}
								class="border-surface-200-800/60 max-w-full min-w-0 space-y-3 border-t px-4 py-3 text-sm"
								transition:slide
							>
								<div class="space-y-1">
									<span class="text-surface-600-400 text-[11px] tracking-wide uppercase"
										>Subject</span
									>
									<p class="text-surface-900-100 font-semibold">
										{historySubject || historyEmail.subject || 'No subject'}
									</p>
								</div>
								<div class="min-w-0 space-y-1">
									<span class="text-surface-600-400 text-[11px] tracking-wide uppercase">Body</span>
									<div
										class="keep-radius text-surface-900-100 max-w-full min-w-0 overflow-x-auto text-sm leading-relaxed !normal-case"
										data-prose-links
									>
										{#if historyBody?.html}
											<div class="pointer-events-none space-y-3" aria-live="polite">
												{@html makePreviewHtmlNonInteractive(historyBody.html)}
											</div>
										{:else if historyBody?.text}
											<p class="whitespace-pre-wrap">{historyBody.text}</p>
										{:else}
											<p class="text-surface-700-300 italic">No body content provided.</p>
										{/if}
									</div>
								</div>
								<p class="text-surface-700-300 text-xs">
									Sent {formatSentTimestamp(historyEmail.lastSentAt ?? historyEmail.last_sent_at)}
								</p>
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#snippet aiComposerToggle(mode, email, sizeClass)}
		{@const immediate = mode === 'immediate'}
		{@const open = Boolean(immediate ? immediateAiOpen : email?.aiComposerOpen)}
		{@const drawerId = getAiComposerPanelId(mode, email)}
		{#if showAiComposer}
			<button
				type="button"
				class={`btn ${sizeClass}flex min-h-11 items-center gap-2 ${open ? 'preset-outlined-error-500' : 'preset-tonal-primary'}`}
				aria-expanded={open}
				aria-controls={open ? drawerId : undefined}
				onclick={() => setAiComposerOpen(immediate, email, !open)}
				disabled={immediate ? immediateAiLoading : email.aiLoading}
			>
				<IconSparkles class="h-4 w-4" />
				<span>{open ? 'Close composer' : 'Compose with AI'}</span>
			</button>
		{/if}
	{/snippet}

	{#snippet aiComposerDrawer(mode, email, promptId, labelText, placeholder, wrapperClass)}
		{@const immediate = mode === 'immediate'}
		{@const open = Boolean(immediate ? immediateAiOpen : email?.aiComposerOpen)}
		{@const drawerId = getAiComposerPanelId(mode, email)}
		{@const prompt = immediate ? immediateAiPrompt : email.aiPrompt}
		{@const loading = immediate ? immediateAiLoading : email.aiLoading}
		{@const error = immediate ? immediateAiError : email.aiError}
		{#if showAiComposer && open}
			<div
				id={drawerId}
				class={`border-primary-600-400/30 bg-primary-600-400/10 ${wrapperClass}space-y-3 border p-4`}
				transition:slide
			>
				<label class="text-surface-800-200 text-sm font-medium" for={promptId}>{labelText}</label>
				<textarea
					id={promptId}
					class="textarea preset-tonal-surface min-h-20 w-full min-w-0 px-4 py-2"
					value={prompt ?? ''}
					oninput={(e) =>
						immediate
							? (immediateAiPrompt = e.currentTarget.value)
							: onUpdateEmail(email.id, { aiPrompt: e.currentTarget.value })}
					{placeholder}
					disabled={loading}></textarea>
				<div class="flex flex-col gap-2 md:flex-row md:items-center md:gap-3">
					<button
						type="button"
						class="btn preset-filled-secondary-500 flex min-h-11 items-center gap-2"
						onclick={() =>
							immediate ? composeImmediateWithAi('immediate') : onComposeEmail(email.id)}
						disabled={!prompt?.trim() || loading}
					>
						{#if loading}
							<IconLoader class="h-4 w-4 animate-spin" /><span>Composing…</span>
						{:else}
							<IconSparkles class="h-4 w-4" /><span>Generate email</span>
						{/if}
					</button>
					<button
						type="button"
						class="btn preset-tonal-surface flex min-h-11 items-center gap-2"
						onclick={() => setAiComposerOpen(immediate, email, false)}
						disabled={loading}><span>Cancel</span></button
					>
				</div>
				{#if error}
					<p role="alert" class="text-error-700-300 text-xs">{error}</p>
				{/if}
			</div>
		{/if}
	{/snippet}

	{#snippet subjectComposerField(mode, email, inputId, preview, placeholder, restoreSelection)}
		{@const immediate = mode === 'immediate'}
		{@const emailId = immediate ? 'immediate' : email.id}
		<div class={`flex min-w-0 flex-col ${immediate ? 'gap-2' : 'gap-1.5'}`}>
			<label class={immediate ? 'label' : 'text-surface-800-200 text-sm font-medium'} for={inputId}
				><span>Subject *</span></label
			>
			<input
				id={inputId}
				class={`input ${immediate ? 'bg-surface-50-950/60' : 'preset-tonal-surface px-4 py-2'} min-h-11 w-full min-w-0`}
				value={(immediate ? immediateEmail.subject : email.subject) ?? ''}
				onfocus={(e) => setActiveEditor(mode, emailId, 'subject', e.currentTarget)}
				onblur={(e) => clearActiveEditor(e.currentTarget)}
				oninput={(e) => handleEmailInput(e, mode, emailId, 'subject', restoreSelection)}
				onkeydown={immediate ? resetImmediateFeedback : undefined}
				{placeholder}
				disabled={immediate ? immediateEmailSending : false}
			/>
			<div
				class="border-surface-300-700/60 bg-surface-50-950/50 text-surface-700-300 border p-2 text-xs"
			>
				<strong class="text-surface-600-400 block text-[11px] tracking-wide uppercase">
					Subject preview
				</strong>
				<p class="text-surface-800-200 mt-1 break-words whitespace-pre-wrap !normal-case">
					{preview || 'Merge tags render here so you can double-check personalisation.'}
				</p>
			</div>
		</div>
	{/snippet}

	{#snippet bodyPreviewCard(immediate, previewId, brandedHtml)}
		<div
			class="border-surface-300-700/60 bg-surface-50-950/50 text-surface-700-300 max-w-full min-w-0 space-y-2 border p-3 text-xs"
		>
			<strong class="text-surface-600-400 block text-[11px] tracking-wide uppercase">
				Body preview
			</strong>
			{#if brandedHtml}
				<div
					class="keep-radius text-surface-900-100 max-w-full min-w-0 overflow-x-auto text-sm leading-relaxed !normal-case"
					id={previewId}
					data-prose-links
				>
					<div class="pointer-events-none space-y-3">
						{@html makePreviewHtmlNonInteractive(brandedHtml)}
					</div>
				</div>
			{:else if immediate}
				<p class="text-surface-600-400 !normal-case">
					Use merge tags like &#123;&#123;event_details_block&#125;&#125; or
					&#123;&#123;volunteer_portal_block&#125;&#125; to add formatted context.
				</p>
			{:else}
				<p class="text-surface-600-400">
					Use the merge tag chips above to add event, shift, and confirmation blocks. Markdown like
					<code>**bold**</code> or <code>[links](https://example.org)</code> is supported.
				</p>
			{/if}
		</div>
	{/snippet}

	{#snippet mergeTagDrawer(emailId, scope, immediate, surfaceClass)}
		{#if mergeTagPreviews.length}
			<div class="space-y-2">
				<strong class="text-surface-600-400 block text-[11px] tracking-wide uppercase">
					Merge tags
				</strong>
				<div class="flex flex-wrap gap-2">
					{#each mergeTagPreviews as tag (tag.token)}
						{@const previewOpen = !!openMergePreviews[getMergePreviewKey(scope, tag.token)]}
						{@const previewPanelId = getMergePreviewPanelId(scope, tag.token)}
						<div class="space-y-1">
							<div class="flex items-center gap-1">
								<button
									type="button"
									class={`${surfaceClass} ${immediate ? 'py-1' : 'py-1.5'} text-surface-800-200 hover:border-primary-600-400/60 border-surface-300-700/70 inline-flex min-h-11 items-center gap-2 border px-3 text-xs font-semibold`}
									onclick={() => insertBodyTag(emailId, tag.token, immediate)}
								>
									{tag.label}
								</button>
								<button
									type="button"
									class={`text-surface-600-400 hover:text-surface-800-200 grid size-11 place-items-center${immediate ? ' p-1' : ''}`}
									aria-label={`Toggle preview for ${tag.label}`}
									aria-expanded={previewOpen}
									aria-controls={previewOpen ? previewPanelId : undefined}
									onclick={() => toggleMergePreview(scope, tag.token)}
								>
									{#if previewOpen}
										<IconChevronUp class="h-4 w-4" />
									{:else}
										<IconChevronDown class="h-4 w-4" />
									{/if}
								</button>
							</div>
							{#if previewOpen}
								<div
									id={previewPanelId}
									class={`border-surface-300-700/60 ${surfaceClass} text-surface-800-200 space-y-2 border p-3 text-xs`}
								>
									<div class="flex items-center justify-between gap-2">
										<code class="text-secondary-700 dark:text-primary-200 text-xs">{tag.token}</code
										>
									</div>
									{#if tag.exampleHtml}
										<div
											class={`pointer-events-none ${tag.block ? 'space-y-2 ' : ''}!normal-case`}
											aria-hidden="true"
										>
											{@html tag.exampleHtml}
										</div>
										{#if tag.block && tag.exampleText}
											<p class="text-surface-900-100 text-[11px] !normal-case">
												Plain text preview: {tag.exampleText}
											</p>
										{/if}
									{:else if tag.exampleText}
										<p class="text-surface-800-200">{tag.exampleText}</p>
									{:else}
										<p class="text-surface-700-300">Preview coming soon.</p>
									{/if}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		{/if}
	{/snippet}

	{#snippet sendFeedbackMessages(feedback)}
		{#if feedback.error}
			<p role="alert" class="text-error-700-300 text-xs">{feedback.error}</p>
		{/if}
		{#if feedback.success}
			<p class="text-success-700-300 text-xs">{feedback.success}</p>
		{/if}
		{#if feedback.warning}
			<div
				role="status"
				class="border-warning-500/40 bg-warning-500/10 text-warning-800-200 flex items-start gap-2 border p-3 text-xs"
			>
				<IconAlertCircle class="mt-0.5 h-4 w-4 flex-shrink-0" />
				<p>{feedback.warning}</p>
			</div>
		{/if}
	{/snippet}

	{#snippet composerSendFooter(mode, email, timingMode, feedback, hasRecipients)}
		{@const immediate = mode === 'immediate'}
		{@const buttonLabel = immediate || timingMode === 'now' ? 'Send email now' : 'Send immediately'}
		{#if immediate}
			{@render sendFeedbackMessages(feedback)}
		{/if}
		<div class={immediate ? 'flex flex-wrap items-center justify-between gap-3' : 'mt-4 space-y-2'}>
			<button
				type="button"
				class="btn preset-filled-primary-500 flex min-h-11 items-center gap-2"
				onclick={(event) => sendComposerEmailNow(mode, email, hasRecipients, timingMode, event)}
				disabled={Boolean(feedback.sending || !hasRecipients)}
			>
				{#if feedback.sending}
					<IconLoader class="h-4 w-4 animate-spin" /><span>Sending…</span>
				{:else}
					<IconSend class="h-4 w-4" /><span>{buttonLabel}</span>
				{/if}
			</button>
			{#if immediate}
				<button
					type="button"
					class="btn preset-tonal-surface min-h-11 text-xs"
					onclick={() => {
						clearImmediateDraft();
						resetImmediateFeedback();
					}}
					disabled={Boolean(feedback.sending)}>Clear draft</button
				>
			{:else}
				{#if !hasRecipients}
					<p class="text-warning-700-300 text-xs">No approved volunteers are ready yet.</p>
				{/if}
				{#if timingMode !== 'now'}
					<p class="text-surface-600-400 text-xs">
						Sending now will override the scheduled delivery.
					</p>
				{/if}
				{@render sendFeedbackMessages(feedback)}
			{/if}
		</div>
	{/snippet}

	<!-- ── Immediate Emails ── -->
	{#if showImmediateEmailOption}
		<section class="min-w-0 space-y-4">
			<div class="card preset-tonal-surface min-w-0 space-y-4 p-4">
				<div class="flex flex-wrap items-start justify-between gap-3">
					<div class="space-y-1">
						<div class="flex items-center gap-2">
							<IconSend class="text-secondary-700 dark:text-primary-300 h-4 w-4" />
							<h3 class="text-surface-900-100 text-base font-semibold">Send immediate update</h3>
						</div>
						<p class="text-surface-600-400 text-sm">
							This message sends immediately to volunteers matching your selected statuses.
						</p>
					</div>
					<div class="flex flex-wrap items-center gap-2 text-xs">
						{@render aiComposerToggle('immediate', null, 'btn-sm ')}
						<span
							class="bg-surface-50-950/60 text-surface-700-300 border-surface-300-700 inline-flex items-center gap-2 border px-3 py-1 font-semibold tracking-wide uppercase"
						>
							Target: {targetVolunteerCount} recipient{targetVolunteerCount === 1 ? '' : 's'}
						</span>
						<span class="text-surface-600-400 flex items-center gap-2">
							<span
								class="border-primary-500 bg-primary-500 text-surface-950 dark:border-primary-500/30 dark:bg-primary-500/10 dark:text-primary-200 border px-2 py-0.5 font-semibold tracking-wide uppercase"
							>
								Send timing: Now
							</span>
						</span>
					</div>
				</div>

				{@render aiComposerDrawer(
					'immediate',
					null,
					'immediate-email-ai-prompt',
					'Describe the immediate update',
					'Share last-minute weather notes, meetup changes, or day-of instructions.',
					''
				)}

				<fieldset class="m-0 min-w-0 space-y-2 border-0 p-0">
					<legend
						class="text-surface-600-400 mb-2 block p-0 text-[11px] font-semibold tracking-wide uppercase"
					>
						Target Statuses
					</legend>
					<div class="flex flex-wrap gap-2">
						{#each [{ value: 'approved', label: 'Approved', count: volunteerCounts.approved || 0, activeColor: 'bg-success-500 text-surface-950 border-success-500' }, { value: 'checked_in', label: 'Checked In', count: volunteerCounts.checkedIn || 0, activeColor: 'bg-primary-500 text-surface-950 border-primary-500' }, { value: 'pending', label: 'Pending', count: volunteerCounts.pending || 0, activeColor: 'bg-warning-500 text-surface-950 border-warning-500' }, { value: 'waitlisted', label: 'Waitlisted', count: volunteerCounts.waitlisted || 0, activeColor: 'bg-surface-300 text-surface-950 border-surface-300' }, { value: 'declined', label: 'Declined', count: volunteerCounts.declined || 0, activeColor: 'bg-error-500 text-surface-950 border-error-500' }] as status (status.value)}
							<label
								class="has-[:focus-visible]:outline-surface-950 dark:has-[:focus-visible]:outline-primary-500 flex min-h-11 cursor-pointer items-center gap-1.5 border-2 px-3 py-1.5 text-xs font-black tracking-wide uppercase transition-colors select-none has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2
								{targetStatuses.includes(status.value)
									? status.activeColor
									: 'border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:text-primary-500'}"
							>
								<input
									type="checkbox"
									value={status.value}
									class="sr-only"
									checked={targetStatuses.includes(status.value)}
									onchange={(e) => {
										if (e.currentTarget.checked) {
											targetStatuses = [...targetStatuses, status.value];
										} else {
											targetStatuses = targetStatuses.filter((s) => s !== status.value);
										}
									}}
								/>
								<span>{status.label} ({status.count})</span>
							</label>
						{/each}
					</div>
				</fieldset>

				{#if !targetVolunteerCount}
					<div
						role="status"
						aria-live="polite"
						class="border-warning-500/40 bg-warning-500/10 text-warning-800-200 flex items-start gap-3 border p-3 text-xs"
					>
						<IconAlertCircle class="mt-0.5 h-4 w-4 flex-shrink-0" />
						<p>No volunteers match the selected statuses. Adjust filters to enable sending.</p>
					</div>
				{/if}

				<div class="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
					{@render subjectComposerField(
						'immediate',
						null,
						'immediate-email-subject',
						immediateSubjectPreview,
						`Urgent update for ${eventDetails.title ?? ''}`,
						false
					)}
					<div
						class="border-surface-300-700/60 bg-surface-50-950/50 text-surface-700-300 min-w-0 border p-2 text-xs"
					>
						<strong class="text-surface-600-400 block text-[11px] tracking-wide uppercase">
							Markdown & merge tips
						</strong>
						<p class="text-surface-600-400 mt-1">
							Markdown supported: {#each markdownHints as hint, idx}
								<code>{hint}</code>{idx < markdownHints.length - 1 ? ', ' : ''}
							{/each}
							. Use the merge tag chips below the body field to personalise content.
						</p>
					</div>
				</div>

				<div class="flex min-w-0 flex-col gap-2">
					<label class="label" for="immediate-email-body"><span>Body *</span></label>
					<textarea
						id="immediate-email-body"
						class="textarea bg-surface-50-950/60 min-h-32 w-full min-w-0"
						value={immediateEmail.body ?? ''}
						onfocus={(e) => setActiveEditor('immediate', 'immediate', 'body', e.currentTarget)}
						onblur={(e) => clearActiveEditor(e.currentTarget)}
						oninput={(e) => handleEmailInput(e, 'immediate', 'immediate', 'body', false)}
						onkeydown={resetImmediateFeedback}
						placeholder="Share meetup adjustments, last-minute needs, or celebration notes."
						disabled={immediateEmailSending}></textarea>
					{@render bodyPreviewCard(
						true,
						'immediate-email-preview',
						immediateBodyPreview?.brandedHtml
					)}
					{@render mergeTagDrawer('immediate', 'immediate', true, 'bg-surface-50-950/70')}
				</div>

				{@render composerSendFooter(
					'immediate',
					null,
					'now',
					immediateFeedback,
					Boolean(targetVolunteerCount)
				)}
			</div>
		</section>
	{/if}

	<!-- ── Scheduled Emails ── -->
	{#if showScheduledEmailsSection}
		<section class="min-w-0 space-y-4">
			{#if showSectionHeaders}
				<div class="card preset-tonal-tertiary flex items-center justify-between px-4 py-2">
					<h2 class="text-lg font-bold">Scheduled Emails</h2>

					<button
						type="button"
						bind:this={headerAddEmailButtonEl}
						onclick={handleAddEmail}
						class="btn btn-sm preset-tonal-primary flex min-h-11 items-center gap-2"
					>
						<IconPlus class="h-3.5 w-3.5" />
						<span>Add email</span>
					</button>
				</div>
				<p class="opacity-70">Auto-send reminders and updates before or after the event</p>
			{:else if scheduledEmails.length === 0}
				<p class="text-surface-600-400 text-sm">
					No scheduled reminders yet. Add a reminder or follow-up template to send automatically
					before or after the event.
				</p>
			{/if}

			{#if showImmediateEmailOption && reconciledScheduledFeedback.length > 0}
				<div class="space-y-2">
					{#each reconciledScheduledFeedback as [feedbackId, feedback] (feedbackId)}
						{@render sendFeedbackMessages(feedback)}
					{/each}
				</div>
			{/if}

			{#each scheduledEmails as email (email.id)}
				{@const emailKey = String(email.id)}
				{@const subjectPreview = buildSubjectPreview(email)}
				{@const bodyPreview = buildBodyPreview(email)}
				{@const timing = getEmailTiming(email.sendOffsetMinutes)}
				{@const timingMode = getTimingModeFromMinutes(email.sendOffsetMinutes)}
				{@const timingHoursValue =
					timingHoursDrafts[emailKey] !== undefined ? timingHoursDrafts[emailKey] : timing.hours}
				{@const timingDirectionValue =
					timing.hours === 0 || timingHoursDrafts[emailKey] !== undefined
						? (timingDirectionDrafts[emailKey] ?? timing.direction)
						: timing.direction}
				{@const feedback = sendNowFeedback[email.id] ?? {
					sending: false,
					error: '',
					success: '',
					warning: ''
				}}
				{@const emailSent = !!email.lastSentAt}
				<div id={`email-card-${email.id}`} class="card preset-tonal-surface min-w-0 space-y-4 p-4">
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div class="min-w-0 space-y-1">
							<h3 class="text-lg font-bold">
								{formatEmailType(email.emailType)}
								<span class="text-tertiary-800-200 block text-sm italic sm:ml-4 sm:inline">
									{#if timingMode === 'now'}
										Not scheduled
									{:else}
										Scheduled {timing.hours} hrs {timing.direction}
									{/if}
								</span>
							</h3>
						</div>
						{#if !emailSent}
							<button
								type="button"
								use:registerEmailRemoveButton={email.id}
								class="btn preset-tonal-error flex min-h-11 items-center gap-2"
								onclick={() => handleRemoveEmail(email.id)}
							>
								<IconTrash class="h-4 w-4" />
								<span>Remove</span>
							</button>
						{/if}
					</div>

					<div class="mt-4 flex min-w-0 flex-wrap items-end justify-between gap-2">
						<div class="flex min-w-0 grow flex-col gap-2">
							<label class="label" for={`email-type-${email.id}`}>Email type</label>
							<select
								id={`email-type-${email.id}`}
								name={`email-type-${email.id}`}
								class="select preset-tonal-surface min-h-11 w-full min-w-0 px-4 py-2"
								value={email.emailType}
								onchange={(e) => handleEmailTypeChange(email, e.currentTarget.value)}
							>
								{#each emailTypeOptions as option (option)}
									<option value={option}>{formatEmailType(option)}</option>
								{/each}
							</select>
						</div>
						{@render aiComposerToggle('scheduled', email, '')}
					</div>

					{@render aiComposerDrawer(
						'scheduled',
						email,
						`email-ai-prompt-${email.id}`,
						'Describe the message',
						"Share the tone, reminders, or updates you'd like this email to cover.",
						'mt-4 '
					)}

					<div class="mt-4 grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
						<div class="border-surface-500/15 flex min-w-0 flex-col gap-1.5 md:border-r md:pr-4">
							<label
								class="text-surface-800-200 text-sm font-medium"
								for={`email-timing-hours-${email.id}`}>Send timing</label
							>
							<div class="flex min-w-0 flex-col gap-2">
								<div class="flex min-w-0 flex-col gap-2 py-1 md:flex-row md:items-center">
									<input
										id={`email-timing-hours-${email.id}`}
										type="number"
										min="0"
										step="1"
										class="input preset-tonal-surface min-h-11 w-full min-w-0 px-4 py-2 md:w-28"
										value={timingHoursValue}
										oninput={(e) =>
											handleTimingHoursInput(email.id, e.currentTarget.value, timingDirectionValue)}
										onblur={(e) => handleTimingHoursBlur(email.id, timing.hours, e.currentTarget)}
									/>
									<select
										id={`email-timing-direction-${email.id}`}
										aria-label="Send timing direction"
										class="select preset-tonal-surface min-h-11 w-full min-w-0 px-4 py-2"
										value={timingDirectionValue}
										onchange={(e) =>
											handleTimingDirectionChange(email.id, e.currentTarget.value, timing.hours)}
									>
										<option value="before">hours before</option>
										<option value="after">hours after</option>
									</select>
								</div>
								{#if timingMode !== 'now'}
									<p class="text-surface-700-300 text-xs">
										This email sends automatically relative to the event start.
									</p>
								{:else}
									<p class="text-surface-600-400 text-xs">This email won't send automatically.</p>
								{/if}
							</div>
						</div>
						{#if email.emailType === 'reminder'}
							<div class="flex min-w-0 flex-col gap-1.5 md:pl-4">
								<span
									class="text-surface-800-200 text-sm font-medium"
									id={`email-confirm-${email.id}`}
								>
									Require confirmation?
								</span>
								<Toggle
									name={`email-confirm-toggle-${email.id}`}
									ariaLabelledby={`email-confirm-${email.id} email-confirm-label-${email.id}`}
									checked={email.requireConfirmation}
									onChange={(v) =>
										handleConfirmationChange({ currentTarget: { checked: v } }, email)}
									class="min-h-11"
								>
									<span id={`email-confirm-label-${email.id}`} class="text-surface-800-200 text-sm"
										>Require attendance confirmation</span
									>
								</Toggle>
							</div>
						{/if}
					</div>

					{@render subjectComposerField(
						'scheduled',
						email,
						`email-subject-${email.id}`,
						subjectPreview,
						`Reminder: ${eventDetails.title ?? ''} starts soon`,
						true
					)}

					<div class="flex min-w-0 flex-col gap-1.5">
						<label class="text-surface-800-200 text-sm font-medium" for={`email-body-${email.id}`}
							>Body *</label
						>
						<textarea
							id={`email-body-${email.id}`}
							class="textarea preset-tonal-surface min-h-32 w-full min-w-0 px-4 py-2"
							value={email.body}
							onfocus={(e) => setActiveEditor('scheduled', email.id, 'body', e.currentTarget)}
							onblur={(e) => clearActiveEditor(e.currentTarget)}
							oninput={(event) => {
								onUpdateEmail(email.id, { body: event.currentTarget.value });
								resetSendNowFeedback(email.id);
							}}
							placeholder="Drop volunteer instructions, call-to-actions, or celebratory recaps."
						></textarea>
						{@render mergeTagDrawer(email.id, `email-${email.id}`, false, 'bg-surface-100-900/70')}
						{@render bodyPreviewCard(false, `email-preview-${email.id}`, bodyPreview?.brandedHtml)}
					</div>

					{#if showImmediateEmailOption}
						{@render composerSendFooter(
							'scheduled',
							email,
							timingMode,
							feedback,
							hasScheduledRecipients
						)}
					{/if}
				</div>
			{/each}

			{#if !showSectionHeaders}
				<div class={scheduledEmails.length > 0 ? 'border-surface-500/15 border-t pt-4' : 'pt-1'}>
					<button
						type="button"
						bind:this={footerAddEmailButtonEl}
						onclick={handleAddEmail}
						class="btn preset-tonal-surface min-h-11 gap-2 font-medium"
					>
						<IconPlus class="h-4 w-4" />
						<span>Add scheduled email</span>
					</button>
				</div>
			{/if}
		</section>
	{/if}
	<ConfirmDialog
		bind:open={broadcastConfirmOpen}
		title={broadcastConfirmTitle}
		description={broadcastConfirmDescription}
		details={broadcastConfirmDetails}
		warning={broadcastConfirmWarning}
		confirmLabel={pendingBroadcastSend?.overridesSchedule ? 'Send immediately' : 'Send email'}
		busyLabel="Sending…"
		cancelLabel="Cancel"
		tone="primary"
		busy={broadcastConfirmBusy}
		returnFocusEl={broadcastConfirmReturnFocusEl}
		onCancel={cancelBroadcastEmailSend}
		onConfirm={confirmBroadcastEmailSend}
	/>
	<LiveStatusRegion message={liveSuccessMessage} announceKey={liveSuccessSeq} />
</div>
