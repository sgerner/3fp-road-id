<script>
	import { onMount, tick, untrack } from 'svelte';
	import { cubicOut } from 'svelte/easing';
	import { fade, fly } from 'svelte/transition';
	import IconBot from '@lucide/svelte/icons/bot';
	import IconSendHorizontal from '@lucide/svelte/icons/send-horizontal';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconX from '@lucide/svelte/icons/x';
	import IconArrowRight from '@lucide/svelte/icons/arrow-right';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconMapPin from '@lucide/svelte/icons/map-pin';
	import IconUndo2 from '@lucide/svelte/icons/undo-2';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import { focusScrollTarget } from '#lib/client/focusTarget.js';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import { acquireDocumentScrollLock, restoreDialogFocus } from '#lib/components/ui/modalDialog.js';
	import {
		buildAssistantBaseStorageKey,
		buildAssistantLocationStorageKey,
		buildAssistantStorageKey,
		buildModeRequestBody as buildAssistantModeRequestBody,
		getAssistantTriggerSuffix,
		matchSafetyReportTemplates,
		mergeInFlightTurnForKey,
		normalizeAssistantActorKey,
		normalizeAssistantMode,
		normalizeReportTopicLabel,
		resolveInFlightLocationHint,
		resolveInFlightTurnCompletion,
		tokenizeReportCitations
	} from '#lib/ai/assistantHelpers.js';
	import {
		normalizeAssistantHref,
		normalizeNavigationTarget,
		renderAssistantMessageHtml
	} from '#lib/ai/assistantMessage';
	import { safeHttpUrl } from '#lib/security/urls';

	/**
	 * @typedef {Object} AssistantRecommendation
	 * @property {string | null} id
	 * @property {string} type
	 * @property {string} title
	 * @property {string | null} subtitle
	 * @property {string | null} summary
	 * @property {string} url
	 * @property {string} reason
	 * @property {string | null} articleId
	 * @property {string | null} chunkId
	 * @property {string | null} contentType
	 */

	/**
	 * @typedef {Object} AssistantReportEvidence
	 * @property {string[]} nextSteps
	 * @property {Array<{ id: string, title: string }>} sections
	 * @property {Array<{ record: string, title: string, url: string }>} sources
	 */

	/**
	 * @typedef {Object} AssistantTemplate
	 * @property {string} assetId
	 * @property {string} title
	 * @property {string} alt
	 * @property {string} src
	 * @property {string | null} pdfUrl
	 * @property {string | null} editableUrl
	 * @property {string | null} canvaTemplateUrl
	 */

	/**
	 * @typedef {Object} AssistantMessage
	 * @property {string} id
	 * @property {'assistant' | 'user'} role
	 * @property {boolean} synthetic
	 * @property {string} mode
	 * @property {string} content
	 * @property {AssistantRecommendation[]} recommendations
	 * @property {{ url: string, label: string, reason?: string } | null} navigationTarget
	 * @property {string | null} followUpQuestion
	 * @property {AssistantReportEvidence | null} reportEvidence
	 * @property {AssistantTemplate[]} templates
	 * @property {Record<string, any> | null} proposal
	 */

	/** @type {AssistantMessage} */
	const DEFAULT_WELCOME = {
		id: 'welcome',
		role: 'assistant',
		synthetic: true,
		mode: 'discover',
		content:
			'Ask for **rides**, **cycling groups**, **volunteer shifts**, **safety guides**, **merch** (`/merch`), or **donations** (`/donate`)—or tell me your city and state to search nearby.',
		recommendations: [],
		navigationTarget: null,
		followUpQuestion: null,
		reportEvidence: null,
		templates: [],
		proposal: null
	};

	let { userId = null, pathname = '/', initialOpen = false } = $props();
	const assistantContext = getAssistantContext();

	let isOpen = $state(false);
	let input = $state('');
	let error = $state('');
	/** @type {{ tone: string, text: string } | null} */
	let statusBanner = $state(null);
	let replyAnnouncement = $state('');
	let replyAnnouncementVersion = 0;
	/** @type {AssistantMessage[]} */
	let messages = $state([DEFAULT_WELCOME]);
	/** @type {Record<string, any>} */
	let proposalStates = $state({});
	let activeLocationHint = $state('');
	/** @type {HTMLDivElement | null} */
	let dialogEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let chatBodyEl = $state(null);
	/** @type {HTMLTextAreaElement | null} */
	let inputTextareaEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let toggleButtonEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let clearButtonEl = $state(null);
	let clearConfirmOpen = $state(false);
	/** @type {HTMLElement | null} */
	let clearConfirmReturnFocusEl = $state(null);
	/** @type {HTMLElement | null} */
	let previousFocusEl = $state(null);
	let focusRestoreVersion = 0;
	let assistantSessionId = $state('');
	let hasMounted = $state(false);
	let lastActorKey = $state('');
	let lastLoadedActorKey = $state('');
	let lastLoadedStorageKey = $state('');
	let lastLoadedLocationStorageKey = $state('');
	let activeTopicOverride = $state('');
	let learnComposerAction = $state(/** @type {'write' | 'ask'} */ ('write'));
	/**
	 * @type {Array<{
	 *   id: string,
	 *   actorKey: string,
	 *   baseStorageKey: string,
	 *   storageKey: string,
	 *   locationStorageKey: string,
	 *   mode: string,
	 *   learnAction: string,
	 *   userEntry: AssistantMessage
	 * }>}
	 */
	let inFlightTurns = $state([]);

	const pageConfig = $derived(assistantContext.pageConfig);
	const discoverContext = $derived(assistantContext.discoverContext);
	const hasPageMode = $derived(assistantContext.hasPageMode);
	const activeMode = $derived(assistantContext.activeMode);
	const pageModeMeta = $derived(assistantContext.pageModeMeta);
	const discoveryModeMeta = $derived(assistantContext.discoveryModeMeta);
	const activeModeMeta = $derived(assistantContext.activeModeMeta);
	const openRideHeader = $derived(
		activeMode === 'discover' && discoveryModeMeta?.isOpenRide
			? assistantContext.openRideContext
			: null
	);
	const effectiveTopic = $derived(
		normalizeReportTopicLabel(activeTopicOverride || pageConfig?.topic || '')
	);
	const maxInputLength = $derived(activeModeMeta?.maxLength || 500);
	const starterPrompts = $derived(activeModeMeta?.starterPrompts || []);
	const showHeaderEyebrow = $derived(
		!hasPageMode &&
			Boolean(
				activeModeMeta?.tabLabel &&
				(activeModeMeta?.isOpenRide || activeModeMeta.tabLabel !== 'General discovery')
			)
	);
	const hasUserMessage = $derived(
		messages.some((entry) => entry?.role === 'user' && !entry?.synthetic)
	);
	const showStarterPrompts = $derived(starterPrompts.length > 0 && !hasUserMessage);
	const effectiveLearnComposerAction = $derived(
		activeMode === 'learn-write' && learnComposerAction === 'ask' && pageConfig?.canAskSavedArticle
			? 'ask'
			: 'write'
	);
	const canPreviewLearnTakeaways = $derived.by(() => {
		if (activeMode !== 'learn-write') return false;
		if (typeof pageConfig?.hasBodyText === 'boolean') {
			return pageConfig.hasBodyText;
		}
		return Boolean(String(pageConfig?.getContext?.()?.bodyMarkdown || '').trim());
	});
	const composerPlaceholder = $derived(
		activeMode === 'learn-write' && effectiveLearnComposerAction === 'ask'
			? 'Ask a question about the saved article…'
			: activeModeMeta?.placeholder ||
					'Ask for rides, groups, volunteer events, articles, or posting help'
	);
	const isAuthoringMode = $derived(
		activeMode === 'learn-write' ||
			activeMode === 'ride-write' ||
			activeMode === 'volunteer-write' ||
			activeMode === 'group-site-write'
	);

	const actorKey = $derived(normalizeAssistantActorKey(userId));
	const baseStorageKey = $derived(buildAssistantBaseStorageKey(userId));
	const storageKey = $derived(buildAssistantStorageKey(userId, activeMode));
	const locationStorageKey = $derived(buildAssistantLocationStorageKey(userId));
	const currentInFlightTurn = $derived(
		inFlightTurns.find(
			(turn) =>
				turn.actorKey === actorKey &&
				turn.storageKey === storageKey &&
				turn.mode === normalizeAssistantMode(activeMode)
		) ?? null
	);
	const sending = $derived(Boolean(currentInFlightTurn));
	const inFlightMode = $derived(currentInFlightTurn?.mode || '');
	const activeLearnAction = $derived(currentInFlightTurn?.learnAction || '');
	const sendingMode = $derived(inFlightMode || activeMode);
	const isSendingAuthoringMode = $derived(
		sendingMode === 'learn-write' ||
			sendingMode === 'ride-write' ||
			sendingMode === 'volunteer-write' ||
			sendingMode === 'group-site-write'
	);
	const canSend = $derived(!sending && input.trim().length > 0);
	const feedbackStorageKey = '3fp-assistant-session-id';
	const feedbackEndpoint = '/api/ai/article-feedback';
	const feedbackSentKeys = new Set();
	const messageShownAt = new Map();

	$effect(() => {
		pathname;
		activeTopicOverride = '';
		learnComposerAction = 'write';
		statusBanner = null;
		error = '';
		clearConfirmOpen = false;
		clearReplyAnnouncement();
	});

	$effect(() => {
		if (!hasMounted) return;
		if (initialOpen && !assistantContext.pendingRequest) {
			untrack(() => openAssistant());
		}
	});

	$effect(() => {
		if (!hasMounted) return;
		const req = assistantContext.pendingRequest;
		if (!req) return;
		untrack(() => {
			assistantContext.consumePendingRequest(req.id);
			if (req.topic) {
				activeTopicOverride = req.topic;
			}
			error = '';
			statusBanner = null;
			openAssistant(req.triggerEl);
			if (sending) {
				return;
			}
			if (req.prompt) {
				input = req.prompt.slice(0, maxInputLength);
			}
			if (req.learnAction) {
				if (req.learnAction === 'ask' && pageConfig?.canAskSavedArticle) {
					learnComposerAction = 'ask';
				} else if (req.learnAction === 'write') {
					learnComposerAction = 'write';
				}
				const fallbackPrompt =
					req.learnAction === 'takeaways'
						? req.prompt || 'Preview key takeaways for my current draft'
						: req.prompt;
				if (fallbackPrompt) {
					if (req.learnAction === 'takeaways' && !canPreviewLearnTakeaways) {
						return;
					}
					input = fallbackPrompt.slice(0, maxInputLength);
					void sendMessage({ learnAction: req.learnAction });
				}
			} else if (req.submit && req.prompt.trim()) {
				void sendMessage();
			}
		});
	});

	/** @type {(() => void) | null} */
	let releaseScrollLock = null;

	function releaseAssistantScrollLock() {
		releaseScrollLock?.();
		releaseScrollLock = null;
	}

	$effect(() => {
		if (!isOpen) return;
		const release = acquireDocumentScrollLock();
		releaseScrollLock = release;
		return () => {
			release();
			if (releaseScrollLock === release) {
				releaseScrollLock = null;
			}
		};
	});

	function ensureStorageHydrated() {
		if (!hasMounted || typeof window === 'undefined') return;
		const actorChanged = actorKey !== lastActorKey;
		if (actorChanged) {
			lastActorKey = actorKey;
			input = '';
			error = '';
			statusBanner = null;
			proposalStates = {};
			activeTopicOverride = '';
			clearConfirmOpen = false;
		}
		if (
			storageKey &&
			(actorChanged ||
				actorKey !== lastLoadedActorKey ||
				storageKey !== lastLoadedStorageKey ||
				locationStorageKey !== lastLoadedLocationStorageKey)
		) {
			loadMessagesFromStorage(
				storageKey,
				activeMode,
				activeModeMeta?.welcome,
				actorKey,
				baseStorageKey,
				locationStorageKey
			);
		}
	}

	/** @param {HTMLElement | null} [explicitTrigger] */
	function openAssistant(explicitTrigger = null) {
		ensureStorageHydrated();
		syncSyntheticWelcome();
		if (isOpen) {
			void tick().then(() => {
				if (!isOpen) return;
				if (window.matchMedia('(min-width: 768px)').matches) inputTextareaEl?.focus();
				else dialogEl?.focus();
			});
			return;
		}
		focusRestoreVersion += 1;
		const candidate =
			explicitTrigger instanceof HTMLElement ? explicitTrigger : document.activeElement;
		previousFocusEl =
			candidate instanceof HTMLElement && candidate !== document.body ? candidate : toggleButtonEl;
		isOpen = true;
		void tick().then(() => {
			if (!isOpen) return;
			if (window.matchMedia('(min-width: 768px)').matches) inputTextareaEl?.focus();
			else dialogEl?.focus();
		});
	}

	function closeAssistant({ restoreFocus = true } = {}) {
		assistantContext.markClosed();
		clearConfirmOpen = false;
		releaseAssistantScrollLock();
		if (!isOpen) {
			if (!restoreFocus) focusRestoreVersion += 1;
			return;
		}
		const restoreTarget = previousFocusEl;
		const restoreVersion = ++focusRestoreVersion;
		isOpen = false;
		clearReplyAnnouncement();
		previousFocusEl = null;
		if (!restoreFocus) return;
		void tick().then(() => {
			if (restoreVersion !== focusRestoreVersion || isOpen) return;
			restoreDialogFocus(restoreTarget, [toggleButtonEl, '#main-content']);
		});
	}

	function toggleAssistant() {
		if (isOpen) closeAssistant();
		else openAssistant(toggleButtonEl);
	}

	function handleModeSwitch(targetPreference) {
		assistantContext.selectMode(targetPreference);
		ensureStorageHydrated();
		syncSyntheticWelcome();
		clearConfirmOpen = false;
		error = '';
		statusBanner = null;
		clearReplyAnnouncement();
		void tick().then(() => {
			resizeInputTextarea();
			inputTextareaEl?.focus();
		});
	}

	function handleDialogKeydown(event) {
		if (event.key !== 'Tab') return;

		const focusable = Array.from(
			dialogEl?.querySelectorAll(
				'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
			) ?? []
		).filter(
			/**
			 * @param {Element} element
			 * @returns {element is HTMLElement}
			 */
			(element) =>
				element instanceof HTMLElement &&
				element.tabIndex >= 0 &&
				!element.hidden &&
				element.getClientRects().length > 0
		);

		if (!focusable.length) {
			event.preventDefault();
			dialogEl?.focus();
			return;
		}

		const first = focusable[0];
		const last = focusable[focusable.length - 1];
		const activeElement = document.activeElement;
		if (
			event.shiftKey &&
			(activeElement === first || activeElement === dialogEl || !dialogEl?.contains(activeElement))
		) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && (activeElement === last || !dialogEl?.contains(activeElement))) {
			event.preventDefault();
			first.focus();
		}
	}

	function handleMessageBodyClick(event) {
		const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
		if (!target) return;
		const href = target.getAttribute('href') || '';
		if (href.startsWith('/')) {
			closeAssistant();
		}
	}

	function generateId(prefix = 'msg') {
		if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
			return `${prefix}-${crypto.randomUUID()}`;
		}
		return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	}

	function recommendationKey(messageId, recommendation) {
		const baseId = String(
			recommendation?.articleId || recommendation?.id || recommendation?.url || ''
		);
		return `${String(messageId || '')}:${baseId}`;
	}

	function formatIndexNumeral(index) {
		return String(index + 1).padStart(2, '0');
	}

	function normalizeRecommendation(item) {
		const type = String(item?.type || '')
			.trim()
			.toLowerCase();
		const articleId = item?.articleId ? String(item.articleId).trim() : null;
		const id = item?.id ? String(item.id).trim() : articleId;
		const rawUrl = String(item?.url || '').trim();
		const url = normalizeAssistantHref(rawUrl);
		return {
			id: id || null,
			type,
			title: String(item?.title || '').trim(),
			subtitle: item?.subtitle ? String(item.subtitle).trim() : null,
			summary: item?.summary ? String(item.summary).trim() : null,
			url,
			reason: String(item?.reason || '').trim(),
			articleId: articleId || null,
			chunkId: item?.chunkId ? String(item.chunkId).trim() : null,
			contentType: item?.contentType ? String(item.contentType).trim() : null
		};
	}

	function normalizeRecommendations(items) {
		if (!Array.isArray(items)) return [];
		return items
			.map((item) => normalizeRecommendation(item))
			.filter((item) => item.title && item.url);
	}

	function normalizeReportEvidence(raw) {
		if (!raw || typeof raw !== 'object') return null;
		const nextSteps = Array.isArray(raw.nextSteps)
			? raw.nextSteps.map((s) => String(s || '').trim()).filter(Boolean)
			: [];
		const sections = Array.isArray(raw.sections)
			? raw.sections
					.filter((sec) => sec?.id && sec?.title)
					.map((sec) => ({ id: String(sec.id).trim(), title: String(sec.title).trim() }))
			: [];
		const sources = Array.isArray(raw.sources)
			? raw.sources
					.filter((src) => src?.record && src?.title)
					.map((src) => ({
						record: String(src.record).trim(),
						title: String(src.title).trim(),
						url: src.url ? safeHttpUrl(String(src.url).trim()) : ''
					}))
			: [];
		if (!nextSteps.length && !sections.length && !sources.length) return null;
		return { nextSteps, sections, sources };
	}

	function ensureAssistantSessionId() {
		if (assistantSessionId) return assistantSessionId;
		if (typeof window === 'undefined') return '';
		try {
			const existing = String(window.localStorage.getItem(feedbackStorageKey) || '').trim();
			if (existing) {
				assistantSessionId = existing;
				return assistantSessionId;
			}
			const created = generateId('assistant-session');
			window.localStorage.setItem(feedbackStorageKey, created);
			assistantSessionId = created;
			return assistantSessionId;
		} catch {
			return '';
		}
	}

	const SYNTHETIC_LEARN_FALLBACK_ID_PATTERN = /^00000000-0000-4000-8000-000000003f9[0-9a-f]$/i;

	function isArticleRecommendation(rec) {
		return (
			rec?.type === 'article' &&
			Boolean(rec?.articleId) &&
			!SYNTHETIC_LEARN_FALLBACK_ID_PATTERN.test(String(rec.articleId).trim())
		);
	}

	function estimateDwellSeconds(messageId) {
		const shownAt = messageShownAt.get(messageId);
		if (!shownAt) return 0;
		return Math.max(0, Math.floor((Date.now() - shownAt) / 1000));
	}

	async function sendArticleFeedback({
		messageId,
		recommendation,
		feedbackType,
		dwellSeconds = 0
	}) {
		if (!isArticleRecommendation(recommendation)) return;
		const articleId = String(recommendation.articleId || '').trim();
		if (!articleId) return;
		const dedupeKey = `${feedbackType}:${messageId}:${articleId}:${recommendation.chunkId || ''}`;
		if (feedbackSentKeys.has(dedupeKey)) return;
		feedbackSentKeys.add(dedupeKey);

		try {
			await fetch(feedbackEndpoint, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					articleId,
					chunkId: recommendation?.chunkId || null,
					feedbackType,
					dwellSeconds:
						feedbackType === 'dwell' ? Math.max(0, Math.round(dwellSeconds)) : undefined,
					sessionId: ensureAssistantSessionId() || null,
					context: {
						pathname,
						surface: 'global_assistant',
						messageId,
						contentType: recommendation?.contentType || null
					}
				})
			});
		} catch {
			// ignore feedback failures
		}
	}

	function queueArticleImpressions(entry) {
		if (!entry || entry.role !== 'assistant') return;
		const recommendations = Array.isArray(entry.recommendations) ? entry.recommendations : [];
		for (const recommendation of recommendations) {
			if (!isArticleRecommendation(recommendation)) continue;
			void sendArticleFeedback({
				messageId: entry.id,
				recommendation,
				feedbackType: 'impression'
			});
		}
	}

	/**
	 * @param {string} [welcomeMode]
	 * @param {string} [welcomeText]
	 * @returns {AssistantMessage}
	 */
	function buildWelcomeMessage(welcomeMode = activeMode, welcomeText = activeModeMeta?.welcome) {
		return {
			...DEFAULT_WELCOME,
			mode: welcomeMode || DEFAULT_WELCOME.mode,
			content: String(welcomeText || '').trim() || DEFAULT_WELCOME.content
		};
	}

	/**
	 * @param {AssistantMessage[]} list
	 * @param {string} [welcomeMode]
	 * @param {string} [welcomeText]
	 * @returns {AssistantMessage[]}
	 */
	function stampSyntheticWelcomeList(
		list,
		welcomeMode = activeMode,
		welcomeText = activeModeMeta?.welcome
	) {
		const nextWelcome = String(welcomeText || '').trim() || DEFAULT_WELCOME.content;
		const nextMode = welcomeMode || DEFAULT_WELCOME.mode;
		let changed = false;
		const updated = list.map((entry) => {
			if (entry.id !== 'welcome' || !entry.synthetic) return entry;
			if (entry.content === nextWelcome && entry.mode === nextMode) return entry;
			changed = true;
			return {
				...entry,
				mode: nextMode,
				content: nextWelcome
			};
		});
		return changed ? updated : list;
	}

	function syncSyntheticWelcome(welcomeMode = activeMode, welcomeText = activeModeMeta?.welcome) {
		const next = stampSyntheticWelcomeList(messages, welcomeMode, welcomeText);
		if (next !== messages) {
			messages = next;
		}
	}

	/**
	 * @param {unknown} raw
	 * @param {{ mode?: string, welcomeMode?: string, welcomeText?: string }} [options]
	 * @returns {AssistantMessage[]}
	 */
	function normalizeSavedMessages(
		raw,
		{
			mode = activeMode,
			welcomeMode = mode || activeMode,
			welcomeText = activeModeMeta?.welcome
		} = {}
	) {
		const targetMode = normalizeAssistantMode(mode);
		const welcomeEntry = buildWelcomeMessage(welcomeMode, welcomeText);
		if (!Array.isArray(raw)) return [welcomeEntry];
		const rows = raw
			.map((entry) => {
				if (!entry || typeof entry !== 'object') return null;
				const role =
					entry.role === 'assistant' ? 'assistant' : entry.role === 'user' ? 'user' : null;
				const content = String(entry.content || '').trim();
				if (!role || !content) return null;
				const isSynthetic = entry.id === 'welcome' || entry.synthetic === true;
				const isWelcomeCard = entry.id === 'welcome' && isSynthetic;
				const entryMode = normalizeAssistantMode(entry.mode);
				if (!isWelcomeCard && entryMode !== targetMode) return null;
				const recommendations = normalizeRecommendations(entry.recommendations);
				const navigationTarget = normalizeNavigationTarget(entry.navigationTarget);
				const followUpQuestion = entry.followUpQuestion
					? String(entry.followUpQuestion).trim()
					: null;
				return /** @type {AssistantMessage} */ ({
					id: entry.id || generateId(role),
					role,
					synthetic: isSynthetic,
					mode: isWelcomeCard ? welcomeEntry.mode : entryMode,
					content: isWelcomeCard ? welcomeEntry.content : content,
					recommendations,
					navigationTarget,
					followUpQuestion,
					reportEvidence: normalizeReportEvidence(entry.reportEvidence),
					templates: Array.isArray(entry.templates) ? entry.templates.slice(0, 3) : [],
					proposal: null
				});
			})
			.filter(
				/**
				 * @param {AssistantMessage | null} entry
				 * @returns {entry is AssistantMessage}
				 */
				(entry) => Boolean(entry)
			)
			.slice(-24);
		if (!rows.length || rows[0]?.role !== 'assistant') {
			return [welcomeEntry, ...rows].slice(-24);
		}
		return rows;
	}

	/**
	 * @param {AssistantMessage[]} list
	 */
	function serializeMessagesForStorage(list) {
		return list.slice(-24).map((entry) => ({
			id: entry.id,
			role: entry.role,
			synthetic: Boolean(entry.synthetic),
			mode: normalizeAssistantMode(entry.mode),
			content: entry.content,
			recommendations: entry.recommendations || [],
			navigationTarget: entry.navigationTarget || null,
			followUpQuestion: entry.followUpQuestion || null,
			reportEvidence: entry.reportEvidence || null,
			templates: entry.templates || []
		}));
	}

	/**
	 * @param {string} targetKey
	 * @param {AssistantMessage[]} list
	 */
	function writeMessagesToStorageKey(targetKey, list) {
		if (typeof window === 'undefined' || !targetKey) return;
		try {
			window.localStorage.setItem(targetKey, JSON.stringify(serializeMessagesForStorage(list)));
		} catch {
			// ignore persistence failures
		}
	}

	function saveMessages() {
		if (
			typeof window === 'undefined' ||
			!hasMounted ||
			!storageKey ||
			actorKey !== lastLoadedActorKey ||
			storageKey !== lastLoadedStorageKey ||
			locationStorageKey !== lastLoadedLocationStorageKey
		) {
			return;
		}
		writeMessagesToStorageKey(storageKey, messages);
		try {
			if (activeLocationHint) {
				window.localStorage.setItem(locationStorageKey, activeLocationHint);
			} else {
				window.localStorage.removeItem(locationStorageKey);
			}
		} catch {
			// ignore persistence failures
		}
	}

	function readStoredMessagesForMode(
		key,
		targetMode,
		targetWelcome,
		fallbackBaseKey = baseStorageKey
	) {
		if (typeof window === 'undefined') {
			return [buildWelcomeMessage(targetMode, targetWelcome)];
		}
		try {
			const rawValue = window.localStorage.getItem(key);
			if (rawValue !== null) {
				return normalizeSavedMessages(JSON.parse(rawValue || '[]'), {
					mode: targetMode,
					welcomeMode: targetMode,
					welcomeText: targetWelcome
				});
			}
			if (fallbackBaseKey && key !== fallbackBaseKey) {
				const legacyRaw = window.localStorage.getItem(fallbackBaseKey);
				if (legacyRaw) {
					return normalizeSavedMessages(JSON.parse(legacyRaw), {
						mode: targetMode,
						welcomeMode: targetMode,
						welcomeText: targetWelcome
					});
				}
			}
			return [buildWelcomeMessage(targetMode, targetWelcome)];
		} catch {
			return [buildWelcomeMessage(targetMode, targetWelcome)];
		}
	}

	function loadMessagesFromStorage(
		key,
		targetMode = activeMode,
		targetWelcome = activeModeMeta?.welcome,
		targetActorKey = actorKey,
		targetBaseStorageKey = baseStorageKey,
		targetLocationStorageKey = locationStorageKey
	) {
		if (typeof window === 'undefined' || !key) return;
		const normalizedMode = normalizeAssistantMode(targetMode);
		let hydrated = readStoredMessagesForMode(
			key,
			normalizedMode,
			targetWelcome,
			targetBaseStorageKey
		);
		try {
			activeLocationHint = targetLocationStorageKey
				? String(window.localStorage.getItem(targetLocationStorageKey) || '').trim()
				: '';
		} catch {
			activeLocationHint = '';
		}
		const mergedResult = mergeInFlightTurnForKey(hydrated, inFlightTurns, {
			actorKey: targetActorKey,
			storageKey: key,
			mode: normalizedMode
		});
		hydrated = mergedResult.messages;
		messages = hydrated;
		messageShownAt.clear();
		for (const entry of messages) {
			if (entry?.role === 'assistant' && entry?.id) {
				messageShownAt.set(entry.id, Date.now());
			}
		}
		lastLoadedActorKey = targetActorKey;
		lastLoadedStorageKey = key;
		lastLoadedLocationStorageKey = targetLocationStorageKey;
		if (mergedResult.merged) {
			writeMessagesToStorageKey(key, hydrated);
		}
	}

	async function scrollAssistantMessageToTop(messageId) {
		await tick();
		if (!chatBodyEl || !messageId) return;
		const target = chatBodyEl.querySelector(`[data-message-id="${messageId}"]`);
		if (!(target instanceof HTMLElement)) return;
		const prefersReducedMotion =
			typeof window !== 'undefined' &&
			window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		chatBodyEl.scrollTo({
			top: Math.max(0, target.offsetTop - 8),
			behavior: prefersReducedMotion ? 'auto' : 'smooth'
		});
	}

	function resizeInputTextarea() {
		if (!inputTextareaEl) return;
		inputTextareaEl.style.height = 'auto';
		const minHeight =
			typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches ? 44 : 40;
		const nextHeight = Math.max(minHeight, Math.min(inputTextareaEl.scrollHeight, 180));
		inputTextareaEl.style.height = `${nextHeight}px`;
	}

	function handleInputKeydown(event) {
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			void sendMessage();
		}
	}

	function handleRecommendationClick(entry, recommendation) {
		if (isArticleRecommendation(recommendation)) {
			void sendArticleFeedback({
				messageId: entry.id,
				recommendation,
				feedbackType: 'click'
			});
			const dwellSeconds = estimateDwellSeconds(entry.id);
			if (dwellSeconds >= 12) {
				void sendArticleFeedback({
					messageId: entry.id,
					recommendation,
					feedbackType: 'dwell',
					dwellSeconds
				});
			}
		}
		closeAssistant();
	}

	function normalizePathnameForCompare(rawPathname = '/') {
		const raw = String(rawPathname || '/').trim() || '/';
		const withoutQueryOrHash = raw.split(/[?#]/, 1)[0] || '/';
		return withoutQueryOrHash.replace(/\/+$/, '') || '/';
	}

	function isExternalHttpsUrl(rawUrl, currentOrigin = '') {
		const trimmed = String(rawUrl || '').trim();
		if (!/^https:\/\//i.test(trimmed)) return false;
		try {
			const parsed = new URL(trimmed);
			if (parsed.protocol !== 'https:') return false;
			if (currentOrigin && parsed.origin === currentOrigin) return false;
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * @param {string} rawUrl
	 * @param {{ currentPathname?: string, currentSearch?: string, fallbackSelectors?: string[] }} [options]
	 */
	function resolveSamePageFocusTarget(
		rawUrl,
		{ currentPathname = '/', currentSearch = '', fallbackSelectors = [] } = {}
	) {
		const trimmed = String(rawUrl || '').trim();
		let isSamePage = false;
		let hashId = '';

		if (trimmed.startsWith('#')) {
			isSamePage = true;
			hashId = trimmed.slice(1).trim();
		} else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
			try {
				const parsed = new URL(trimmed, 'https://internal.invalid');
				if (
					normalizePathnameForCompare(parsed.pathname) ===
						normalizePathnameForCompare(currentPathname) &&
					parsed.search === (currentSearch || '')
				) {
					isSamePage = true;
					hashId = parsed.hash.replace(/^#/, '').trim();
				}
			} catch {
				isSamePage = false;
			}
		}

		return {
			isSamePage,
			hashId,
			candidateSelectors: [
				hashId ? `#${hashId}` : '',
				...fallbackSelectors,
				'#ride-rsvp-actions',
				'#unclaimed-heading',
				'#ride-title',
				'main h1',
				'#main-content'
			].filter(Boolean)
		};
	}

	/**
	 * @param {AssistantMessage} entry
	 * @param {MouseEvent} event
	 */
	function handleNavigationTargetClick(entry, event) {
		const targetUrl = entry?.navigationTarget?.url || '';
		const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
		if (isExternalHttpsUrl(targetUrl, currentOrigin)) {
			closeAssistant();
			return;
		}

		const samePage = resolveSamePageFocusTarget(targetUrl, {
			currentPathname: typeof window !== 'undefined' ? window.location.pathname : pathname,
			currentSearch: typeof window !== 'undefined' ? window.location.search : '',
			fallbackSelectors: openRideHeader?.targetSelector ? [openRideHeader.targetSelector] : []
		});
		if (samePage.isSamePage && typeof document !== 'undefined') {
			event?.preventDefault();
			closeAssistant({ restoreFocus: false });
			void tick().then(() => {
				for (const selector of samePage.candidateSelectors) {
					const el = document.querySelector(selector);
					if (el instanceof HTMLElement) {
						if (samePage.hashId && typeof window !== 'undefined') {
							window.history.pushState(window.history.state, '', `#${samePage.hashId}`);
						}
						focusScrollTarget(el);
						return;
					}
				}
			});
			return;
		}

		closeAssistant();
	}

	/**
	 * @param {string} targetId
	 * @param {MouseEvent | null} [event]
	 */
	function openTarget(targetId, event = null) {
		event?.preventDefault();
		const cleanId = String(targetId || '')
			.replace(/^#/, '')
			.trim();
		if (!cleanId || typeof document === 'undefined') return;

		closeAssistant({ restoreFocus: false });

		void tick().then(() => {
			if (typeof pageConfig?.onCitationSelect === 'function') {
				pageConfig.onCitationSelect(cleanId);
				return;
			}
			const target = document.getElementById(cleanId);
			if (!target) {
				if (window.location.pathname !== '/learn/safer-cycling-better-messages') {
					window.location.assign(`/learn/safer-cycling-better-messages#${cleanId}`);
				}
				return;
			}
			window.history.pushState(window.history.state, '', `#${cleanId}`);
			focusScrollTarget(target);
		});
	}

	function handleReportCitationClick(event, targetId) {
		openTarget(targetId, event);
	}

	/**
	 * @param {AssistantMessage} entry
	 */
	function getSafetyReportMessageSegments(entry) {
		/** @type {string[]} */
		const knownIds = [];
		if (Array.isArray(pageConfig?.report?.sources)) {
			for (const src of pageConfig.report.sources) {
				const rec = String(src?.record || src?.id || '').trim();
				if (rec) knownIds.push(rec);
			}
		}
		if (Array.isArray(entry?.reportEvidence?.sources)) {
			for (const src of entry.reportEvidence.sources) {
				const rec = String(src?.record || '').trim();
				if (rec) knownIds.push(rec);
			}
		}
		return tokenizeReportCitations(entry?.content || '', knownIds.length ? knownIds : null);
	}

	function hideRecommendation(messageId, recommendation) {
		const key = recommendationKey(messageId, recommendation);
		messages = messages.map((entry) => {
			if (entry.id !== messageId) return entry;
			return {
				...entry,
				recommendations: (entry.recommendations || []).filter(
					(rec) => recommendationKey(messageId, rec) !== key
				)
			};
		});
		saveMessages();
	}

	async function handleHideRecommendation(event, entry, recommendation) {
		event.preventDefault();
		event.stopPropagation();
		if (!isArticleRecommendation(recommendation)) return;

		hideRecommendation(entry.id, recommendation);

		await sendArticleFeedback({
			messageId: entry.id,
			recommendation,
			feedbackType: 'hide'
		});
	}

	function submitStarterPrompt(promptText) {
		if (sending || !promptText) return;
		input = promptText.slice(0, maxInputLength);
		void sendMessage();
	}

	function triggerLearnTakeawaysPreview() {
		if (sending || !canPreviewLearnTakeaways) return;
		const current = pageConfig?.getContext?.() ?? {};
		if (!String(current.bodyMarkdown || '').trim()) {
			return;
		}
		error = '';
		statusBanner = null;
		if (!input.trim()) {
			input = 'Preview key takeaways for my current draft';
		}
		void sendMessage({ learnAction: 'takeaways' });
	}

	async function handleApplyProposal(messageId, proposal) {
		if (!proposal || !pageConfig) return;
		error = '';
		statusBanner = null;

		if (
			proposal.kind === 'learn-draft' ||
			proposal.kind === 'ride-draft' ||
			proposal.kind === 'volunteer-draft'
		) {
			const result = await pageConfig.applyDraft?.(proposal);
			if (!result?.ok) {
				proposalStates = {
					...proposalStates,
					[messageId]: {
						status: 'conflict',
						message:
							result?.error ||
							'Your draft changed after this suggestion was created. Ask again so your latest edits are preserved.'
					}
				};
				return;
			}
			proposalStates = {
				...proposalStates,
				[messageId]: {
					status: 'applied',
					message: 'Draft applied to the editor. You can undo before making conflicting edits.'
				}
			};
			void announce(proposalStates[messageId].message);
			return;
		}

		if (proposal.kind === 'group-site-draft') {
			const result = await pageConfig.applyDraft?.(proposal);
			if (!result?.ok) {
				proposalStates = {
					...proposalStates,
					[messageId]: {
						status: 'conflict',
						message:
							result?.error ||
							'Your page changed after this draft was created. Ask the assistant again so it uses your latest edits.'
					}
				};
				return;
			}
			proposalStates = {
				...proposalStates,
				[messageId]: {
					status: 'applied',
					message: 'Website proposal applied as a draft. Review it, then publish when ready.'
				}
			};
			void announce(proposalStates[messageId].message);
		}
	}

	async function handleApplySummary(messageId, proposal) {
		if (!proposal?.summary || !pageConfig?.applySummary) return;
		const result = await pageConfig.applySummary(proposal);
		if (!result?.ok) {
			proposalStates = {
				...proposalStates,
				[messageId]: {
					...(proposalStates[messageId] || {}),
					summaryStatus: 'conflict',
					summaryMessage:
						result?.error ||
						'Your summary field changed after this suggestion was created. Ask again to refresh.'
				}
			};
			return;
		}
		proposalStates = {
			...proposalStates,
			[messageId]: {
				...(proposalStates[messageId] || {}),
				summaryStatus: 'applied',
				summaryMessage: 'Summary applied to article details.'
			}
		};
		void announce(proposalStates[messageId].summaryMessage);
	}

	function dismissProposal(messageId) {
		proposalStates = {
			...proposalStates,
			[messageId]: { status: 'dismissed', message: 'Kept your current editor content.' }
		};
		void announce(proposalStates[messageId].message);
	}

	async function handleUndoActiveDraft() {
		if (!pageConfig?.undoDraft) return;
		const result = await pageConfig.undoDraft();
		if (!result?.ok) {
			const conflictMsg =
				result?.error ||
				'Your draft changed after you applied this suggestion, so undo was skipped to protect newer edits.';
			statusBanner = { tone: 'warning', text: conflictMsg };
			const nextStates = { ...proposalStates };
			for (const [id, state] of Object.entries(nextStates)) {
				if (state?.status === 'applied') {
					nextStates[id] = { ...state, status: 'conflict', message: conflictMsg };
				}
			}
			proposalStates = nextStates;
			return;
		}
		statusBanner = { tone: 'success', text: 'Reverted the applied AI draft.' };
		const nextStates = { ...proposalStates };
		for (const [id, state] of Object.entries(nextStates)) {
			if (state?.status === 'applied') {
				nextStates[id] = {
					...state,
					status: 'undone',
					message: 'Reverted the applied AI draft.'
				};
			}
		}
		proposalStates = nextStates;
	}

	async function handleUndoActiveSummary() {
		if (!pageConfig?.undoSummary) return;
		const result = await pageConfig.undoSummary();
		if (!result?.ok) {
			const conflictMsg =
				result?.error ||
				'The summary changed after applying, so undo was skipped to protect your edits.';
			statusBanner = {
				tone: 'warning',
				text: conflictMsg
			};
			const nextStates = { ...proposalStates };
			for (const [id, state] of Object.entries(nextStates)) {
				if (state?.summaryStatus === 'applied') {
					nextStates[id] = {
						...state,
						summaryStatus: 'conflict',
						summaryMessage: conflictMsg
					};
				}
			}
			proposalStates = nextStates;
			return;
		}
		statusBanner = { tone: 'success', text: 'Reverted the applied summary.' };
		const nextStates = { ...proposalStates };
		for (const [id, state] of Object.entries(nextStates)) {
			if (state?.summaryStatus === 'applied') {
				nextStates[id] = {
					...state,
					summaryStatus: 'undone',
					summaryMessage: 'Reverted the applied summary.'
				};
			}
		}
		proposalStates = nextStates;
	}

	function clearReplyAnnouncement() {
		replyAnnouncementVersion += 1;
		replyAnnouncement = '';
	}

	/**
	 * @param {AssistantMessage | null | undefined} entry
	 * @returns {string}
	 */
	function buildAssistantReplyAnnouncement(entry) {
		const rawText = [entry?.content, entry?.followUpQuestion]
			.filter(Boolean)
			.join(' ')
			.replace(/•\s*/g, '')
			.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
			.replace(/\*\*([^*]+)\*\*/g, '$1')
			.replace(/\*([^*]+)\*/g, '$1')
			.replace(/`([^`]+)`/g, '$1')
			.replace(/\s+/g, ' ')
			.trim();
		const actionCount =
			(entry?.navigationTarget ? 1 : 0) +
			(entry?.proposal ? 1 : 0) +
			(Array.isArray(entry?.templates) ? entry.templates.length : 0);
		const recommendationCount = Array.isArray(entry?.recommendations)
			? entry.recommendations.length
			: 0;
		/** @type {string[]} */
		const attachments = [];
		if (actionCount > 0) {
			attachments.push(`${actionCount} ${actionCount === 1 ? 'action' : 'actions'}`);
		}
		if (recommendationCount > 0) {
			attachments.push(
				`${recommendationCount} ${recommendationCount === 1 ? 'recommendation' : 'recommendations'}`
			);
		}
		if (!attachments.length) return rawText;
		const summary = `${attachments.join(' and ')} attached.`;
		return rawText ? `${rawText} ${summary}` : summary;
	}

	/**
	 * @param {AssistantMessage | null | undefined} entry
	 */
	function announceAssistantReply(entry) {
		return announce(buildAssistantReplyAnnouncement(entry));
	}

	/**
	 * @param {string} nextText
	 */
	async function announce(nextText) {
		replyAnnouncementVersion += 1;
		const currentVersion = replyAnnouncementVersion;
		replyAnnouncement = '';
		if (!nextText || !isOpen) return;
		await tick();
		if (currentVersion !== replyAnnouncementVersion) return;
		replyAnnouncement = nextText;
	}

	/**
	 * @param {{
	 *   requestActorKey: string,
	 *   requestBaseStorageKey: string,
	 *   requestStorageKey: string,
	 *   requestMode: string,
	 *   requestWelcome: string,
	 *   userEntry: AssistantMessage,
	 *   assistantEntry: AssistantMessage
	 * }} params
	 */
	async function commitInFlightAssistantEntry({
		requestActorKey,
		requestBaseStorageKey,
		requestStorageKey,
		requestMode,
		requestWelcome,
		userEntry,
		assistantEntry
	}) {
		const storedOriginMessages =
			actorKey === requestActorKey && storageKey === requestStorageKey && activeMode === requestMode
				? messages
				: readStoredMessagesForMode(
						requestStorageKey,
						requestMode,
						requestWelcome,
						requestBaseStorageKey
					);

		const completion = resolveInFlightTurnCompletion({
			currentMessages: messages,
			currentActorKey: actorKey,
			currentStorageKey: storageKey,
			currentMode: activeMode,
			storedOriginMessages,
			requestActorKey,
			requestStorageKey,
			requestMode,
			userEntry,
			assistantEntry
		});

		writeMessagesToStorageKey(completion.persistedStorageKey, completion.persistedMessages);

		if (completion.appliesToActiveView) {
			messages = completion.nextActiveMessages;
			lastLoadedActorKey = requestActorKey;
			lastLoadedStorageKey = completion.persistedStorageKey;
			messageShownAt.set(assistantEntry.id, Date.now());
			if (!assistantEntry.synthetic) {
				queueArticleImpressions(assistantEntry);
			}
			void announceAssistantReply(assistantEntry);
			await scrollAssistantMessageToTop(assistantEntry.id);
		}
	}

	/** @param {{ learnAction?: string }} [options] */
	async function sendMessage(options = {}) {
		const explicitLearnAction =
			options.learnAction || (activeMode === 'learn-write' ? effectiveLearnComposerAction : '');
		const message = input.trim();
		if (sending || !message) return;

		ensureStorageHydrated();

		const requestId = generateId('req');
		const requestActorKey = actorKey;
		const requestBaseStorageKey = baseStorageKey;
		const requestMode = normalizeAssistantMode(activeMode);
		const requestStorageKey = storageKey;
		const requestLocationStorageKey = locationStorageKey;
		const requestPathname = pathname;
		const requestPageConfig = pageConfig;
		const requestDiscoverContext = discoverContext;
		const requestTopic = effectiveTopic;
		const requestWelcome = activeModeMeta?.welcome || DEFAULT_WELCOME.content;
		input = '';
		error = '';
		statusBanner = null;
		clearReplyAnnouncement();

		/** @type {AssistantMessage} */
		const userEntry = {
			id: generateId('user'),
			role: 'user',
			synthetic: false,
			mode: requestMode,
			content: message,
			recommendations: [],
			navigationTarget: null,
			followUpQuestion: null,
			reportEvidence: null,
			templates: [],
			proposal: null
		};
		inFlightTurns = [
			...inFlightTurns,
			{
				id: requestId,
				actorKey: requestActorKey,
				baseStorageKey: requestBaseStorageKey,
				storageKey: requestStorageKey,
				locationStorageKey: requestLocationStorageKey,
				mode: requestMode,
				learnAction: explicitLearnAction,
				userEntry
			}
		];

		/** @type {AssistantMessage[]} */
		const nextMessages = [
			...stampSyntheticWelcomeList(messages, requestMode, requestWelcome),
			userEntry
		];
		messages = nextMessages;
		writeMessagesToStorageKey(requestStorageKey, nextMessages);
		lastLoadedActorKey = requestActorKey;
		lastLoadedStorageKey = requestStorageKey;
		lastLoadedLocationStorageKey = requestLocationStorageKey;

		try {
			const requestBody = buildAssistantModeRequestBody({
				mode: requestMode,
				pathname: requestPathname,
				conversationMessages: nextMessages,
				pageConfig: requestPageConfig,
				discoverContext: requestDiscoverContext,
				effectiveTopic: requestTopic,
				explicitLearnAction
			});
			const response = await fetch('/api/ai/assistant', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(requestBody)
			});
			const payload = await response.json().catch(() => ({}));
			const reportEvidence = normalizeReportEvidence(payload?.reportEvidence);

			if (!response.ok) {
				const errMsg = payload?.error || 'Unable to reach the assistant right now.';
				if (
					actorKey === requestActorKey &&
					storageKey === requestStorageKey &&
					activeMode === requestMode
				) {
					error = errMsg;
				}
				if (reportEvidence?.sections?.length) {
					const assistantId = generateId('assistant');
					await commitInFlightAssistantEntry({
						requestActorKey,
						requestBaseStorageKey,
						requestStorageKey,
						requestMode,
						requestWelcome,
						userEntry,
						assistantEntry: {
							id: assistantId,
							role: 'assistant',
							synthetic: true,
							mode: requestMode,
							content: errMsg,
							recommendations: [],
							navigationTarget: null,
							followUpQuestion: null,
							reportEvidence,
							templates: [],
							proposal: null
						}
					});
				}
				return;
			}
			const hintResolution = resolveInFlightLocationHint({
				currentActorKey: actorKey,
				currentLocationStorageKey: locationStorageKey,
				currentLocationHint: activeLocationHint,
				requestActorKey,
				requestLocationStorageKey,
				requestMode,
				responseLocationHint: payload?.context?.locationHint
			});
			if (hintResolution.appliesToActiveActor) {
				activeLocationHint = hintResolution.nextActiveLocationHint;
			} else if (
				typeof window !== 'undefined' &&
				hintResolution.persistedLocationStorageKey &&
				hintResolution.persistedLocationHint
			) {
				try {
					window.localStorage.setItem(
						hintResolution.persistedLocationStorageKey,
						hintResolution.persistedLocationHint
					);
				} catch {
					// ignore persistence failures
				}
			}

			const templates =
				requestMode === 'safety-report' && requestPageConfig?.report
					? matchSafetyReportTemplates(requestPageConfig.report, message, requestTopic)
					: [];

			const assistantId = generateId('assistant');
			/** @type {AssistantMessage} */
			const assistantEntry = {
				id: assistantId,
				role: 'assistant',
				synthetic: false,
				mode: requestMode,
				content: String(payload?.reply || 'Here is what I found.'),
				recommendations: normalizeRecommendations(payload?.recommendations),
				navigationTarget: normalizeNavigationTarget(payload?.navigationTarget),
				followUpQuestion: payload?.followUpQuestion
					? String(payload.followUpQuestion).trim()
					: null,
				reportEvidence,
				templates,
				proposal: payload?.proposal || null
			};
			await commitInFlightAssistantEntry({
				requestActorKey,
				requestBaseStorageKey,
				requestStorageKey,
				requestMode,
				requestWelcome,
				userEntry,
				assistantEntry
			});
		} catch (sendError) {
			if (
				actorKey === requestActorKey &&
				storageKey === requestStorageKey &&
				activeMode === requestMode
			) {
				error = sendError?.message || 'Unable to reach the assistant right now.';
			}
			const assistantId = generateId('assistant');
			await commitInFlightAssistantEntry({
				requestActorKey,
				requestBaseStorageKey,
				requestStorageKey,
				requestMode,
				requestWelcome,
				userEntry,
				assistantEntry: {
					id: assistantId,
					role: 'assistant',
					synthetic: true,
					mode: requestMode,
					content:
						'I hit a temporary connection issue. Please try again in a moment or rephrase your request.',
					recommendations: [],
					navigationTarget: null,
					followUpQuestion: null,
					reportEvidence: null,
					templates: [],
					proposal: null
				}
			});
		} finally {
			inFlightTurns = inFlightTurns.filter((turn) => turn.id !== requestId);
			resizeInputTextarea();
		}
	}

	function openClearConfirm() {
		if (sending || !hasUserMessage) return;
		clearConfirmReturnFocusEl = clearButtonEl;
		clearConfirmOpen = true;
	}

	function cancelClearConfirm() {
		clearConfirmOpen = false;
	}

	function clearChat() {
		if (sending) return;
		if (!hasUserMessage) return;
		messages = [buildWelcomeMessage(activeMode, activeModeMeta?.welcome)];
		if (activeMode === 'discover') {
			activeLocationHint = '';
		}
		error = '';
		statusBanner = null;
		clearReplyAnnouncement();
		proposalStates = {};
		messageShownAt.clear();
		saveMessages();
		clearConfirmReturnFocusEl = inputTextareaEl;
	}

	onMount(() => {
		if (typeof window === 'undefined') return;
		ensureAssistantSessionId();
		lastActorKey = actorKey;
		loadMessagesFromStorage(
			storageKey,
			activeMode,
			activeModeMeta?.welcome,
			actorKey,
			baseStorageKey,
			locationStorageKey
		);
		hasMounted = true;

		const onGlobalKeydown = (event) => {
			if (!isOpen || clearConfirmOpen || event.key !== 'Escape') return;
			event.preventDefault();
			closeAssistant();
		};
		const onOpenLogin = () => closeAssistant({ restoreFocus: false });
		document.addEventListener('keydown', onGlobalKeydown);
		window.addEventListener('open-login', onOpenLogin);
		resizeInputTextarea();
		return () => {
			document.removeEventListener('keydown', onGlobalKeydown);
			window.removeEventListener('open-login', onOpenLogin);
		};
	});

	$effect(() => {
		if (!hasMounted || typeof window === 'undefined') return;
		const nextActor = actorKey;
		const key = storageKey;
		const baseKey = baseStorageKey;
		const locKey = locationStorageKey;
		const mode = activeMode;
		const welcome = activeModeMeta?.welcome;
		const actorChanged = nextActor !== lastActorKey;
		if (
			!key ||
			(!actorChanged &&
				nextActor === lastLoadedActorKey &&
				key === lastLoadedStorageKey &&
				locKey === lastLoadedLocationStorageKey)
		) {
			return;
		}
		untrack(() => {
			if (actorChanged) {
				lastActorKey = nextActor;
				input = '';
				error = '';
				statusBanner = null;
				clearReplyAnnouncement();
				proposalStates = {};
				activeTopicOverride = '';
				clearConfirmOpen = false;
			}
			loadMessagesFromStorage(key, mode, welcome, nextActor, baseKey, locKey);
		});
	});

	$effect(() => {
		if (!hasMounted) return;
		const mode = activeMode;
		const welcome = activeModeMeta?.welcome;
		untrack(() => {
			syncSyntheticWelcome(mode, welcome);
		});
	});

	$effect(() => {
		messages;
		activeLocationHint;
		saveMessages();
	});

	$effect(() => {
		input;
		resizeInputTextarea();
	});
</script>

{#if isOpen}
	<button
		type="button"
		transition:fade={{ duration: 180 }}
		class="bg-surface-950/80 fixed inset-0 z-[79] cursor-default rounded-none border-0"
		tabindex="-1"
		aria-label="Close 3FP assistant"
		onclick={() => closeAssistant()}
	></button>
{/if}

<div class="assistant-lane-root relative {isOpen ? 'z-[80]' : ''}">
	{#if isOpen}
		<div
			id="global-assistant-dialog"
			bind:this={dialogEl}
			transition:fly={{ y: -8, duration: 180, easing: cubicOut }}
			class="assistant-lane-dialog border-surface-500 border-t-primary-500 bg-surface-900 text-surface-50 fixed right-2 bottom-2 z-[80] flex h-[min(82dvh,44rem)] w-[min(30rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-none border-2 border-t-4 md:top-[calc(var(--app-header-height,4.5rem)+0.5rem)] md:right-4 md:bottom-auto md:h-[min(calc(100dvh-var(--app-header-height,4.5rem)-6rem),38rem)]"
			role="dialog"
			aria-label="3FP assistant"
			aria-modal="true"
			tabindex="-1"
			onkeydown={handleDialogKeydown}
		>
			<header class="border-surface-800 bg-surface-950 shrink-0 border-b-2 px-4 py-3">
				<div class="flex items-center justify-between gap-3">
					<div class="flex min-w-0 items-center gap-3">
						<div
							class="bg-primary-500 text-surface-950 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-none font-black"
							aria-hidden="true"
						>
							<IconBot class="h-4 w-4" />
						</div>
						<div class="min-w-0">
							{#if showHeaderEyebrow}
								<p class="text-primary-500 m-0 text-[10px] font-bold tracking-[0.22em] uppercase">
									{activeModeMeta?.tabLabel}
								</p>
							{/if}
							<h2
								class="text-surface-50! m-0 truncate text-sm leading-tight font-black uppercase italic"
							>
								3FP Assistant
							</h2>
							<p class="text-surface-300 m-0 truncate text-[11px]">
								{activeModeMeta?.subtitle || 'Personalized rides, groups & guides'}
							</p>
						</div>
					</div>
					<div class="flex shrink-0 items-center gap-2">
						<button
							bind:this={clearButtonEl}
							type="button"
							disabled={sending || !hasUserMessage}
							class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex min-h-9 items-center justify-center rounded-none border-2 px-2.5 py-1.5 text-[11px] font-black tracking-wider uppercase transition-colors disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							onclick={openClearConfirm}
						>
							Clear
						</button>
						<button
							type="button"
							class="border-surface-500 bg-surface-950 text-surface-50 hover:border-error-500 hover:bg-error-500 hover:text-surface-950 inline-flex h-9 w-9 items-center justify-center rounded-none border-2 transition-colors pointer-coarse:size-11"
							onclick={() => closeAssistant()}
							aria-label="Close assistant"
						>
							<IconX class="h-4 w-4" />
						</button>
					</div>
				</div>
				{#if openRideHeader}
					<div
						class="border-surface-800 bg-surface-900 mt-2.5 flex flex-wrap items-center justify-between gap-2 border px-2.5 py-2 text-[11px]"
						data-testid="assistant-open-ride-strip"
					>
						<div class="flex min-w-0 items-center gap-2">
							<span
								class="bg-primary-500 text-surface-950 shrink-0 px-2 py-0.5 font-black tracking-[0.16em] uppercase"
							>
								Open Ride
							</span>
							<span class="text-surface-50 truncate font-black">
								{openRideHeader.title}
							</span>
						</div>
						{#if openRideHeader.participationLabel}
							<span
								class="border-surface-600 bg-surface-950 text-surface-100 shrink-0 border px-2 py-0.5 text-[10px] font-bold tracking-[0.12em] uppercase"
								data-testid="assistant-open-ride-participation"
							>
								{openRideHeader.participationLabel}
							</span>
						{/if}
					</div>
				{/if}
				{#if activeMode === 'discover' && activeLocationHint}
					<div
						class="border-surface-800 mt-2.5 flex items-center gap-1.5 border-t pt-2 text-[11px]"
						data-testid="assistant-location-hint"
					>
						<span
							class="bg-primary-500 text-surface-950 inline-flex items-center gap-1 px-2 py-0.5 font-black tracking-[0.16em] uppercase"
						>
							<IconMapPin class="h-3 w-3" aria-hidden="true" />
							Area
						</span>
						<span class="text-surface-200 truncate font-bold">{activeLocationHint}</span>
					</div>
				{/if}
			</header>

			{#if hasPageMode && pageModeMeta}
				<div
					class="border-surface-800 bg-surface-950 flex shrink-0 border-b-2 px-2 pointer-coarse:gap-2"
					role="group"
					aria-label="Assistant mode"
				>
					<button
						type="button"
						aria-pressed={activeMode !== 'discover'}
						class="rounded-none px-3 py-2 text-[11px] font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {activeMode !==
						'discover'
							? 'border-primary-500 text-primary-500 -mb-0.5 border-b-4'
							: 'text-surface-300 hover:text-surface-50'}"
						onclick={() => handleModeSwitch('page')}
					>
						{pageModeMeta.tabLabel}
					</button>
					<button
						type="button"
						aria-pressed={activeMode === 'discover'}
						class="rounded-none px-3 py-2 text-[11px] font-black tracking-[0.16em] uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {activeMode ===
						'discover'
							? 'border-primary-500 text-primary-500 -mb-0.5 border-b-4'
							: 'text-surface-300 hover:text-surface-50'}"
						onclick={() => handleModeSwitch('discover')}
					>
						{discoveryModeMeta.tabLabel}
					</button>
				</div>
			{/if}

			{#if isAuthoringMode && (pageConfig?.canUndoDraft || pageConfig?.canUndoSummary || pageConfig?.undoConflictMessage)}
				<div
					class="border-surface-800 bg-surface-950 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs"
				>
					{#if pageConfig?.undoConflictMessage}
						<span class="text-surface-300">{pageConfig.undoConflictMessage}</span>
					{:else}
						<span class="text-surface-300 font-semibold">AI changes applied to editor</span>
						<div class="flex flex-wrap items-center gap-2">
							{#if pageConfig?.canUndoDraft}
								<button
									type="button"
									class="border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex items-center gap-1.5 rounded-none border-2 px-2.5 py-1 text-[11px] font-black tracking-wide uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									onclick={() => handleUndoActiveDraft()}
								>
									<IconUndo2 class="h-3.5 w-3.5" />
									Undo draft
								</button>
							{/if}
							{#if pageConfig?.canUndoSummary}
								<button
									type="button"
									class="border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 inline-flex items-center gap-1.5 rounded-none border-2 px-2.5 py-1 text-[11px] font-black tracking-wide uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									onclick={() => handleUndoActiveSummary()}
								>
									<IconUndo2 class="h-3.5 w-3.5" />
									Undo summary
								</button>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
			<div
				class="bg-surface-900 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
				role="region"
				aria-label="Assistant conversation"
				bind:this={chatBodyEl}
				onclick={handleMessageBodyClick}
			>
				{#each messages as entry (entry.id)}
					<div
						class={`flex ${entry.role === 'user' ? 'justify-end' : 'justify-start'}`}
						data-message-id={entry.id}
						data-message-role={entry.role}
					>
						<div
							class={`w-[94%] rounded-none border-2 p-3 ${
								entry.role === 'user'
									? 'border-secondary-500 bg-secondary-500 text-surface-50'
									: 'border-surface-800 border-l-primary-500 bg-surface-950 text-surface-50 border-l-4'
							}`}
						>
							<div class="assistant-message-copy m-0 text-sm leading-relaxed break-words">
								{#if entry.id === 'welcome' && entry.synthetic}
									{@html renderAssistantMessageHtml(activeModeMeta?.welcome || entry.content)}
								{:else if entry.role === 'assistant' && entry.mode === 'safety-report'}
									<p class="m-0 whitespace-pre-line">
										{#each getSafetyReportMessageSegments(entry) as segment}
											{#if segment.type === 'citation'}
												<a
													href={`#${segment.targetId}`}
													class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 mx-0.5 inline-flex items-center px-1.5 py-0.5 align-middle text-[11px] font-black uppercase no-underline transition pointer-coarse:my-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center"
													onclick={(event) => openTarget(segment.targetId, event)}
													>{segment.label}</a
												>
											{:else}{segment.value}{/if}
										{/each}
									</p>
								{:else}
									{@html renderAssistantMessageHtml(entry.content)}
								{/if}
							</div>

							{#if entry.followUpQuestion}
								<p class="text-surface-300 m-0 mt-2 text-xs whitespace-pre-line">
									{entry.followUpQuestion}
								</p>
							{/if}

							{#if entry.navigationTarget}
								{@const externalHttpsTarget = isExternalHttpsUrl(
									entry.navigationTarget.url,
									typeof window !== 'undefined' ? window.location.origin : ''
								)}
								<a
									href={entry.navigationTarget.url}
									target={externalHttpsTarget ? '_blank' : undefined}
									rel={externalHttpsTarget ? 'noopener noreferrer' : undefined}
									class="group bg-primary-500 text-surface-950 hover:bg-tertiary-500 mt-3 inline-flex items-center gap-1.5 rounded-none px-3 py-2 text-xs font-black tracking-wider uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									data-testid="assistant-action-button"
									onclick={(event) => handleNavigationTargetClick(entry, event)}
								>
									<IconArrowRight
										class="h-3.5 w-3.5 transition-transform motion-safe:group-hover:translate-x-1"
									/>
									{entry.navigationTarget.label}
								</a>
								{#if entry.navigationTarget.reason}
									<p class="text-surface-300 m-0 mt-1 text-[11px]">
										{entry.navigationTarget.reason}
									</p>
								{/if}
							{/if}

							{#if entry.reportEvidence}
								<div class="border-surface-800 mt-3 space-y-3 border-t-2 pt-3 text-xs">
									{#if entry.reportEvidence.nextSteps?.length}
										<div>
											<p
												class="text-primary-500 m-0 mb-1 text-[10px] font-bold tracking-[0.2em] uppercase"
											>
												Explore next
											</p>
											<ul class="text-surface-300 m-0 list-disc space-y-1 pl-4">
												{#each entry.reportEvidence.nextSteps as step}
													<li>{step}</li>
												{/each}
											</ul>
										</div>
									{/if}

									{#if entry.reportEvidence.sections?.length}
										<div>
											<p
												class="text-primary-500 m-0 mb-1.5 text-[10px] font-bold tracking-[0.2em] uppercase"
											>
												Report sections
											</p>
											<ul class="border-surface-800 m-0 list-none border-t p-0">
												{#each entry.reportEvidence.sections as section, sIdx}
													<li class="border-surface-800 border-b">
														<a
															href={`#${section.id}`}
															class="text-surface-50 hover:bg-primary-500 hover:text-surface-950 flex items-center justify-between gap-2 px-2 py-2 font-bold transition hover:no-underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
															onclick={(event) => handleReportCitationClick(event, section.id)}
														>
															<span class="flex min-w-0 items-center gap-2">
																<span
																	class="text-tertiary-500 shrink-0 font-black italic tabular-nums"
																>
																	{formatIndexNumeral(sIdx)}
																</span>
																<span class="truncate">{section.title}</span>
															</span>
															<IconArrowRight class="h-3.5 w-3.5 shrink-0" />
														</a>
													</li>
												{/each}
											</ul>
										</div>
									{/if}

									{#if entry.reportEvidence.sources?.length}
										<div>
											<p
												class="text-primary-500 m-0 mb-1.5 text-[10px] font-bold tracking-[0.2em] uppercase"
											>
												Cited sources
											</p>
											<ul class="m-0 list-none space-y-1.5 p-0">
												{#each entry.reportEvidence.sources as source}
													<li
														class="border-surface-800 bg-surface-900 flex flex-wrap items-center gap-1.5 border p-2 pointer-coarse:gap-2"
													>
														<a
															href={`#ref-${source.record}`}
															class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 px-1.5 py-0.5 text-[11px] font-black uppercase hover:no-underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center"
															onclick={(event) =>
																handleReportCitationClick(event, `ref-${source.record}`)}
														>
															{source.record}
														</a>
														<span class="text-surface-50 text-xs">{source.title}</span>
														{#if source.url}
															<a
																href={source.url}
																target="_blank"
																rel="noopener noreferrer"
																class="text-primary-500 hover:text-tertiary-500 ml-auto text-[11px] font-bold underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center"
															>
																Original source ↗
															</a>
														{/if}
													</li>
												{/each}
											</ul>
										</div>
									{/if}
								</div>
							{/if}

							{#if entry.templates?.length}
								<div class="border-surface-800 mt-3 space-y-2 border-t-2 pt-3">
									<p class="text-primary-500 m-0 text-[10px] font-bold tracking-[0.2em] uppercase">
										Example templates to adapt
									</p>
									<div class="grid gap-2 sm:grid-cols-2">
										{#each entry.templates as template (template.assetId)}
											<div class="border-surface-800 bg-surface-900 border p-2">
												<img
													src={template.src}
													alt={template.alt}
													class="bg-surface-50 aspect-[4/3] w-full object-contain"
													loading="lazy"
												/>
												<p class="text-surface-50 m-0 mt-1.5 text-xs font-bold">{template.title}</p>
												<div class="mt-1 flex flex-wrap gap-2 text-[11px]">
													{#if template.pdfUrl}
														<a
															href={template.pdfUrl}
															download
															class="text-primary-500 font-bold underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center"
															>PDF</a
														>
													{/if}
													{#if template.editableUrl}
														<a
															href={template.editableUrl}
															download
															class="text-primary-500 font-bold underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center"
															>PowerPoint</a
														>
													{/if}
													{#if template.canvaTemplateUrl}
														<a
															href={template.canvaTemplateUrl}
															target="_blank"
															rel="noopener noreferrer"
															class="text-primary-500 font-bold underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center"
															>Canva ↗</a
														>
													{/if}
												</div>
											</div>
										{/each}
									</div>
								</div>
							{/if}

							{#if entry.proposal}
								{@const pState = proposalStates[entry.id] || {}}
								<div class="border-surface-500 bg-surface-900 mt-3 space-y-3 border-2 p-3">
									{#if entry.proposal.kind === 'learn-draft'}
										<div class="flex items-center justify-between gap-2">
											<p
												class="text-primary-500 m-0 text-[10px] font-bold tracking-[0.2em] uppercase"
											>
												Draft suggestion preview
											</p>
										</div>
										<div
											class="border-surface-800 bg-surface-950 text-surface-50 max-h-52 overflow-y-auto border p-2.5 text-xs leading-relaxed whitespace-pre-wrap"
										>
											{entry.proposal.draft}
										</div>
										{#if pState.status === 'conflict'}
											<p
												class="bg-warning-500 text-surface-950 m-0 px-3 py-2 text-xs font-bold"
												role="alert"
											>
												{pState.message}
											</p>
										{:else if pState.status === 'applied'}
											<p class="text-primary-500 m-0 text-xs font-bold">Applied to editor</p>
										{:else if pState.status === 'dismissed' || pState.status === 'undone'}
											<p class="text-surface-300 m-0 text-xs">{pState.message}</p>
										{:else}
											<div class="flex flex-wrap gap-2">
												<button
													type="button"
													class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 rounded-none px-3 py-2 text-xs font-black tracking-wider uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
													onclick={() => handleApplyProposal(entry.id, entry.proposal)}
												>
													Use this draft
												</button>
												<button
													type="button"
													class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 rounded-none border-2 px-3 py-2 text-xs font-bold uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
													onclick={() => dismissProposal(entry.id)}
												>
													Keep current
												</button>
											</div>
										{/if}
									{:else if entry.proposal.kind === 'learn-takeaways'}
										{#if entry.proposal.summary}
											<div class="border-surface-800 space-y-2 border-b pb-3">
												<div class="flex flex-wrap items-center justify-between gap-2">
													<p
														class="text-primary-500 m-0 text-[10px] font-bold tracking-[0.2em] uppercase"
													>
														Summary suggestion
													</p>
													{#if pState.summaryStatus === 'applied'}
														<span class="text-primary-500 text-xs font-bold"
															>Applied to summary</span
														>
													{:else}
														<button
															type="button"
															class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 rounded-none px-2.5 py-1 text-[11px] font-black uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
															onclick={() => handleApplySummary(entry.id, entry.proposal)}
														>
															Use summary
														</button>
													{/if}
												</div>
												<p class="text-surface-50 m-0 text-xs leading-relaxed">
													{entry.proposal.summary}
												</p>
												{#if pState.summaryStatus === 'conflict'}
													<p
														class="bg-warning-500 text-surface-950 m-0 px-2.5 py-1.5 text-xs font-bold"
														role="alert"
													>
														{pState.summaryMessage}
													</p>
												{/if}
											</div>
										{/if}
										<p
											class="text-primary-500 m-0 text-[10px] font-bold tracking-[0.2em] uppercase"
										>
											Takeaway preview
										</p>
										<ul class="text-surface-50 m-0 list-disc space-y-1 pl-4 text-xs">
											{#each entry.proposal.takeaways as takeaway}
												<li>{takeaway}</li>
											{/each}
										</ul>
									{:else if entry.proposal.kind === 'ride-draft' || entry.proposal.kind === 'volunteer-draft' || entry.proposal.kind === 'group-site-draft'}
										<p
											class="text-primary-500 m-0 text-[10px] font-bold tracking-[0.2em] uppercase"
										>
											{entry.proposal.kind === 'ride-draft'
												? 'Proposed ride updates'
												: entry.proposal.kind === 'volunteer-draft'
													? 'Proposed volunteer event updates'
													: 'Proposed website updates'}
										</p>
										{#if entry.proposal.summary?.length}
											<ul class="text-surface-50 m-0 list-none space-y-1.5 p-0 text-xs">
												{#each entry.proposal.summary as item}
													<li class="flex items-start gap-2">
														<IconCheck class="text-primary-500 mt-0.5 h-3.5 w-3.5 shrink-0" />
														<span>{item}</span>
													</li>
												{/each}
											</ul>
										{/if}
										{#if pState.status === 'conflict'}
											<p
												class="bg-warning-500 text-surface-950 m-0 px-3 py-2 text-xs font-bold"
												role="alert"
											>
												{pState.message}
											</p>
										{:else if pState.status === 'applied'}
											<p class="text-primary-500 m-0 text-xs font-bold">
												{entry.proposal.kind === 'ride-draft'
													? 'Applied to ride form'
													: entry.proposal.kind === 'volunteer-draft'
														? 'Applied to event form'
														: 'Applied to website draft'}
											</p>
										{:else if pState.status === 'dismissed' || pState.status === 'undone'}
											<p class="text-surface-300 m-0 text-xs">{pState.message}</p>
										{:else}
											<div class="flex flex-wrap gap-2">
												<button
													type="button"
													class="bg-primary-500 text-surface-950 hover:bg-tertiary-500 rounded-none px-3 py-2 text-xs font-black tracking-wider uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
													onclick={() => handleApplyProposal(entry.id, entry.proposal)}
												>
													{entry.proposal.kind === 'ride-draft'
														? 'Apply to ride form'
														: entry.proposal.kind === 'volunteer-draft'
															? 'Apply to event form'
															: 'Apply to website'}
												</button>
												<button
													type="button"
													class="border-surface-500 bg-surface-950 text-surface-50 hover:border-primary-500 rounded-none border-2 px-3 py-2 text-xs font-bold uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
													onclick={() => dismissProposal(entry.id)}
												>
													{entry.proposal.kind === 'group-site-draft'
														? 'Keep current site'
														: 'Keep current form'}
												</button>
											</div>
										{/if}
									{/if}
								</div>
							{/if}

							{#if entry.recommendations?.length}
								<div class="border-surface-800 mt-3 border-t-2">
									{#each entry.recommendations as rec, recIdx}
										<div class="border-surface-800 border-b py-2.5">
											<a
												href={rec.url}
												class="group text-surface-50 hover:bg-primary-500 hover:text-surface-950 block p-2 transition hover:no-underline"
												onclick={() => handleRecommendationClick(entry, rec)}
											>
												<div class="flex items-start gap-2.5">
													<span
														class="text-tertiary-500 group-hover:text-secondary-500 shrink-0 text-sm font-black italic tabular-nums"
													>
														{formatIndexNumeral(recIdx)}
													</span>
													<div class="min-w-0 flex-1">
														<div
															class="flex items-center gap-1.5 text-[10px] font-bold tracking-[0.18em] uppercase opacity-75"
														>
															<IconSparkles class="h-3 w-3" />
															{rec.type}
														</div>
														<p class="m-0 text-sm leading-snug font-black uppercase">
															{rec.title}
														</p>
														{#if rec.subtitle}
															<p class="m-0 text-xs opacity-75">{rec.subtitle}</p>
														{/if}
														{#if rec.reason}
															<p class="m-0 mt-1 text-xs opacity-85">{rec.reason}</p>
														{/if}
													</div>
													<IconArrowRight
														class="mt-1 h-4 w-4 shrink-0 transition motion-safe:group-hover:translate-x-1"
													/>
												</div>
											</a>
											{#if isArticleRecommendation(rec)}
												<div class="mt-1.5 flex flex-wrap items-center gap-2 px-2">
													<button
														type="button"
														class="border-surface-500 bg-surface-900 text-surface-300 hover:border-warning-500 hover:bg-warning-500 hover:text-surface-950 min-h-9 rounded-none border-2 px-3 py-1 text-[11px] font-bold uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
														onclick={(event) => handleHideRecommendation(event, entry, rec)}
													>
														Hide
													</button>
												</div>
											{/if}
										</div>
									{/each}
								</div>
							{/if}
						</div>
					</div>
				{/each}

				{#if sending}
					<div class="flex justify-start" role="status" aria-live="polite">
						<div
							class="border-surface-800 border-l-primary-500 bg-surface-950 text-surface-50 w-[94%] rounded-none border-2 border-l-4 p-3"
						>
							<div class="text-surface-300 flex items-center gap-2 text-sm">
								<IconLoader
									class="text-primary-500 h-4 w-4 motion-safe:animate-spin"
									aria-hidden="true"
								/>
								<span>
									{activeLearnAction === 'takeaways'
										? 'Preparing takeaway preview…'
										: sendingMode === 'safety-report'
											? 'Reading the review & sources…'
											: isSendingAuthoringMode
												? 'Preparing draft preview…'
												: 'Searching 3 Feet Please…'}
								</span>
							</div>
						</div>
					</div>
				{/if}
			</div>

			<div
				class="sr-only"
				role="status"
				aria-live="polite"
				aria-atomic="true"
				data-testid="assistant-reply-announcer"
			>
				{replyAnnouncement}
			</div>

			{#if statusBanner}
				<div
					class="shrink-0 px-4 py-2 text-xs font-bold {statusBanner.tone === 'warning'
						? 'bg-warning-500 text-surface-950'
						: 'bg-success-500 text-surface-950'}"
					role="status"
				>
					{statusBanner.text}
				</div>
			{/if}

			{#if error}
				<div
					class="bg-error-500 text-surface-950 shrink-0 px-4 py-2 text-xs font-bold"
					role="alert"
				>
					{error}
				</div>
			{/if}

			{#if showStarterPrompts}
				<div
					class="border-surface-800 bg-surface-950 flex shrink-0 gap-1.5 overflow-x-auto border-t px-3 py-2 pointer-coarse:gap-2"
					role="group"
					aria-label="Starter prompts"
				>
					{#each starterPrompts as promptItem}
						<button
							type="button"
							class="border-surface-500 bg-surface-900 text-surface-300 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 shrink-0 rounded-none border px-2.5 py-1 text-[11px] font-bold transition disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							disabled={sending}
							onclick={() => submitStarterPrompt(promptItem)}
						>
							{promptItem}
						</button>
					{/each}
				</div>
			{/if}

			<form
				class="border-surface-800 bg-surface-950 shrink-0 space-y-2 border-t-2 p-3"
				onsubmit={(event) => {
					event.preventDefault();
					void sendMessage();
				}}
			>
				{#if activeMode === 'learn-write'}
					<div class="space-y-1">
						<div class="flex flex-wrap items-center justify-between gap-2">
							{#if pageConfig?.canAskSavedArticle}
								<div
									class="flex flex-wrap items-center gap-1.5 pointer-coarse:gap-2"
									role="group"
									aria-label="Writing action"
								>
									<button
										type="button"
										aria-pressed={effectiveLearnComposerAction === 'write'}
										class="rounded-none border px-2.5 py-1 text-[11px] font-black tracking-wide uppercase transition disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11 {effectiveLearnComposerAction ===
										'write'
											? 'border-primary-500 bg-surface-900 text-primary-500'
											: 'border-surface-500 bg-surface-900 text-surface-300 hover:border-primary-500 hover:text-surface-50'}"
										disabled={sending}
										onclick={() => {
											learnComposerAction = 'write';
											error = '';
											inputTextareaEl?.focus();
										}}
									>
										Draft
									</button>
									<button
										type="button"
										aria-pressed={effectiveLearnComposerAction === 'ask'}
										class="rounded-none border px-2.5 py-1 text-[11px] font-black tracking-wide uppercase transition disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11 {effectiveLearnComposerAction ===
										'ask'
											? 'border-primary-500 bg-surface-900 text-primary-500'
											: 'border-surface-500 bg-surface-900 text-surface-300 hover:border-primary-500 hover:text-surface-50'}"
										disabled={sending}
										onclick={() => {
											learnComposerAction = 'ask';
											error = '';
											inputTextareaEl?.focus();
										}}
									>
										Saved Q&amp;A
									</button>
								</div>
							{/if}
							<button
								type="button"
								class="border-surface-500 bg-surface-900 text-surface-50 hover:border-primary-500 hover:bg-primary-500 hover:text-surface-950 rounded-none border px-2.5 py-1 text-[11px] font-black tracking-wide uppercase transition disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								disabled={sending || !canPreviewLearnTakeaways}
								aria-describedby={!canPreviewLearnTakeaways
									? 'assistant-takeaways-hint'
									: undefined}
								title={!canPreviewLearnTakeaways
									? 'Add article text to preview takeaways'
									: undefined}
								onclick={triggerLearnTakeawaysPreview}
							>
								Preview takeaways
							</button>
						</div>
						{#if !canPreviewLearnTakeaways}
							<p id="assistant-takeaways-hint" class="text-surface-400 m-0 text-[11px]">
								Add article text to preview takeaways.
							</p>
						{/if}
					</div>
				{/if}

				<label for="assistant-message-input" class="sr-only">
					Ask 3FP Assistant ({activeModeMeta?.tabLabel || 'AI'})
				</label>
				<div class="flex items-end gap-2">
					<textarea
						id="assistant-message-input"
						bind:this={inputTextareaEl}
						bind:value={input}
						rows="1"
						placeholder={composerPlaceholder}
						maxlength={maxInputLength}
						class="border-surface-500 bg-surface-950 text-surface-50 placeholder:text-surface-400 focus:border-primary-500 focus-visible:outline-primary-500 w-full resize-none rounded-none border-2 p-2.5 text-sm focus:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 pointer-coarse:min-h-11"
						disabled={sending}
						onkeydown={handleInputKeydown}></textarea>
					<button
						type="submit"
						class="bg-primary-500 text-surface-950 hover:bg-primary-400 disabled:bg-surface-800 disabled:text-surface-400 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-none font-black transition-colors pointer-coarse:size-11"
						disabled={!canSend}
						aria-label="Send message"
					>
						<IconSendHorizontal class="h-4 w-4" />
					</button>
				</div>
			</form>
		</div>
	{/if}

	<button
		bind:this={toggleButtonEl}
		type="button"
		aria-haspopup="dialog"
		aria-expanded={isOpen}
		aria-controls={isOpen ? 'global-assistant-dialog' : undefined}
		class="group border-primary-500 bg-surface-950 text-surface-50 hover:bg-primary-500 hover:text-surface-950 inline-flex h-9 min-h-9 min-w-9 items-center justify-center gap-1.5 rounded-none border-2 px-2.5 text-xs font-black tracking-[0.16em] uppercase transition-colors sm:px-3 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
		onclick={toggleAssistant}
	>
		{#if isOpen}
			<IconX class="h-4 w-4" aria-hidden="true" />
			<span class="sr-only">Close 3FP assistant</span>
		{:else}
			<IconSparkles
				class="text-primary-500 group-hover:text-surface-950 h-3.5 w-3.5 shrink-0"
				aria-hidden="true"
			/>
			<span class="text-[11px] font-black tracking-[0.16em] uppercase sm:text-xs">AI</span>
			<span class="sr-only">{getAssistantTriggerSuffix(activeModeMeta)}</span>
		{/if}
	</button>
</div>

<ConfirmDialog
	bind:open={clearConfirmOpen}
	title="Clear assistant chat?"
	description="This will erase the current conversation and its saved history in this browser."
	warning="This action cannot be undone."
	confirmLabel="Clear chat"
	cancelLabel="Cancel"
	tone="danger"
	busy={sending}
	returnFocusEl={clearConfirmReturnFocusEl}
	onCancel={cancelClearConfirm}
	onConfirm={clearChat}
/>

<style>
	.assistant-lane-dialog,
	.assistant-lane-dialog *,
	.assistant-lane-root,
	.assistant-lane-root * {
		border-radius: 0 !important;
		box-shadow: none !important;
		backdrop-filter: none !important;
	}

	.assistant-message-copy :global(a.assistant-link) {
		color: var(--color-primary-500);
		font-weight: 700;
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	.assistant-message-copy :global(a.assistant-link:hover) {
		background-color: var(--color-primary-500);
		color: var(--color-surface-950);
		text-decoration: none;
	}

	.assistant-message-copy :global(strong) {
		color: var(--color-surface-50);
		font-weight: 800;
	}

	.assistant-message-copy :global(code.assistant-inline-code) {
		background-color: var(--color-surface-900);
		border: 1px solid var(--color-surface-700);
		color: var(--color-primary-500);
		font-size: 0.8125rem;
		padding: 0.05rem 0.3rem;
	}

	.assistant-message-copy :global(a.assistant-link code.assistant-inline-code) {
		color: inherit;
		border-color: currentColor;
		background: transparent;
	}

	@media (pointer: coarse) {
		.assistant-lane-dialog :is(button, a) {
			min-height: 2.75rem;
			min-width: 2.75rem;
		}

		.assistant-lane-dialog .assistant-message-copy :global(a.assistant-link) {
			min-height: auto;
			min-width: auto;
		}
	}
</style>
