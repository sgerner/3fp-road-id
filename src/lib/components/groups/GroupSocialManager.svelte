<script>
	import { buildMonthGrid } from '#lib/calendar/monthGrid';
	import { onDestroy, onMount, tick } from 'svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { createUnsavedNavigationGuard } from '#lib/client/navigation';
	import { SOCIAL_TONE_OPTIONS as AI_TONE_OPTIONS } from '#lib/ai/socialTones';
	import { fade, slide } from 'svelte/transition';
	import IconSparkles from '@lucide/svelte/icons/sparkles';
	import IconLoader from '@lucide/svelte/icons/loader-circle';
	import IconX from '@lucide/svelte/icons/x';
	import IconCalendar from '@lucide/svelte/icons/calendar';
	import IconImage from '@lucide/svelte/icons/image';
	import IconUpload from '@lucide/svelte/icons/upload';
	import IconClock from '@lucide/svelte/icons/clock';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconMaximize2 from '@lucide/svelte/icons/maximize-2';
	import IconMinimize2 from '@lucide/svelte/icons/minimize-2';
	import IconMessageCircle from '@lucide/svelte/icons/message-circle';
	import IconReply from '@lucide/svelte/icons/reply';
	import IconSend from '@lucide/svelte/icons/send';
	import IconChevronLeft from '@lucide/svelte/icons/chevron-left';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconRefreshCw from '@lucide/svelte/icons/refresh-cw';
	import BrandFacebook from '#lib/icons/BrandFacebook.svelte';
	import BrandInstagram from '#lib/icons/BrandInstagram.svelte';
	import IconExternalLink from '@lucide/svelte/icons/external-link';
	import IconTrash2 from '@lucide/svelte/icons/trash';
	import IconEdit3 from '@lucide/svelte/icons/pen-line';
	import IconAlertCircle from '@lucide/svelte/icons/circle-alert';
	import ArtworkStyleFields from '#lib/components/ai/ArtworkStyleFields.svelte';
	import ConfirmDialog from '#lib/components/ui/ConfirmDialog.svelte';
	import UnsavedNavigationDialog from '#lib/components/ui/UnsavedNavigationDialog.svelte';
	import {
		acquireDocumentScrollLock,
		isDialogBackdropClick,
		restoreDialogFocus
	} from '#lib/components/ui/modalDialog.js';
	import FileUploadTrigger from '#lib/components/ui/FileUploadTrigger.svelte';
	import LandmarkAside from '#lib/components/ui/LandmarkAside.svelte';
	import ResponsiveTableScroll from '#lib/components/ui/ResponsiveTableScroll.svelte';
	import {
		IMAGE_STYLE_PRESETS,
		buildArtworkStyleOptions,
		validateArtworkStyleSelection
	} from '#lib/ai/artworkStudio';
	import {
		DEFAULT_SOCIAL_IMAGE_GENERATION_MODEL_ID,
		SOCIAL_IMAGE_GENERATION_MODELS
	} from '#lib/ai/imageGenerationModels';
	import { toaster } from '../../../routes/toaster-svelte';

	/** @type {Record<string, any>} */
	let { slug = '', canManageSocial = false, showClaimMessage = false, group = null } = $props();

	const PLATFORMS = ['facebook', 'instagram'];
	const POST_TARGETS = ['page', 'story'];

	const CALENDAR_HOURS = Array.from({ length: 16 }, (_, index) => index + 6);
	const CALENDAR_STATUSES = new Set(['scheduled', 'queued', 'publishing', 'published', 'failed']);
	const UPCOMING_CARD_STATUSES = new Set([
		'draft',
		'scheduled',
		'queued',
		'publishing',
		'failed',
		'cancelled'
	]);
	const COMMENTS_PAGE_SIZE = 20;

	const PUBLISHABLE_STATUSES = new Set(['draft', 'scheduled', 'queued', 'failed', 'cancelled']);
	const CANCELLABLE_STATUSES = new Set(['scheduled', 'queued']);
	const DELETABLE_STATUSES = new Set(['draft', 'scheduled', 'failed', 'cancelled']);

	/** @type {any} */
	let loading = $state(false);
	/** @type {any} */
	let loadingPosts = $state(false);
	/** @type {any} */
	let loadError = $state('');
	/** @type {any} */
	let actionError = $state('');
	/** @type {any} */
	let actionNotice = $state('');

	/** @type {any} */
	let accounts = $state([]);
	/** @type {any} */
	let posts = $state([]);
	/** @type {any} */
	let comments = $state([]);
	/** @type {any} */
	let commentsTotal = $state(0);
	/** @type {any} */
	let commentsOffset = $state(0);
	/** @type {any} */
	let loadingComments = $state(false);
	/** @type {any} */
	let pendingConnections = $state([]);
	/** @type {any} */
	let autoCommentSyncStarted = $state(false);

	/** @type {any} */
	let submittingIntent = $state('');
	/** @type {any} */
	let syncingComments = $state(false);
	/** @type {any} */
	let uploadingMedia = $state(false);
	/** @type {any} */
	let queuedMediaFiles = $state([]);
	/** @type {any} */
	let composerModalOpen = $state(false);
	/** @type {any} */
	let composerDialog = $state(null);
	/** @type {HTMLElement | null} */
	let composerReturnFocusEl = null;
	/** @type {(() => void) | null} */
	let releaseComposerScrollLock = null;

	function lockComposerScroll() {
		if (!releaseComposerScrollLock) {
			releaseComposerScrollLock = acquireDocumentScrollLock();
		}
	}

	function unlockComposerScroll() {
		releaseComposerScrollLock?.();
		releaseComposerScrollLock = null;
	}

	onDestroy(() => {
		unlockComposerScroll();
	});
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
	 *   onCancel: () => void;
	 * }}
	 */
	let confirmDialogConfig = $state({
		title: 'Confirm action',
		description: '',
		details: [],
		warning: '',
		confirmLabel: 'Confirm',
		busyLabel: '',
		cancelLabel: 'Cancel',
		tone: 'danger',
		returnFocusEl: null,
		onConfirm: () => {},
		onCancel: () => {}
	});

	$effect(() => {
		if (composerModalOpen && composerDialog && !composerDialog.open) {
			lockComposerScroll();
			try {
				composerDialog.showModal();
			} catch (error) {
				unlockComposerScroll();
				throw error;
			}
			if (!composerDialog.open) {
				unlockComposerScroll();
			}
		}
	});
	/** @type {any} */
	let composerPreviewExpanded = $state(false);
	/** @type {any} */
	let mobilePreviewOpen = $state(false);
	/** @type {any} */
	let composerReadOnly = $state(false);
	/** @type {any} */
	let editingPostId = $state('');
	/** @type {any} */
	let composerSourceStatus = $state('');
	/** @type {any} */
	let calendarView = $state('month');
	/** @type {any} */
	let calendarReference = $state(new Date());
	/** @type {any} */
	let showConnectionsPanel = $state(false);
	/** @type {any} */
	let socialConnectionsResolved = $state(false);

	/** @type {any} */
	let accountActionPending = $state({});
	/** @type {any} */
	let postActionPending = $state({});
	/** @type {any} */
	let replyPending = $state({});
	/** @type {any} */
	let aiReplyPending = $state({});
	/** @type {any} */
	let replyDrafts = $state({});
	/** @type {any} */
	let activeReplyCommentId = $state(null);

	/** @type {any} */
	let composerCaption = $state('');
	/** @type {any} */
	let composerPostTarget = $state('page');
	/** @type {any} */
	let composerPlatforms = $state([]);
	/** @type {any} */
	let composerMedia = $state([]);
	/** @type {any} */
	let composerScheduledFor = $state('');
	/** @type {any} */
	let composerAiPrompt = $state('');
	/** @type {any} */
	let composerAiAddPageText = $state(false);
	/** @type {any} */
	let composerContentLibraryItemId = $state('');
	let savedComposerSnapshot = $state('');
	/** @type {any} */
	let loadingLibrary = $state(false);
	/** @type {any} */
	let contentLibrary = $state([]);
	/** @type {any} */
	let contentLibraryFilter = $state('all');
	/** @type {any} */
	let libraryUploadFiles = $state([]);
	/** @type {any} */
	let libraryUploading = $state(false);
	/** @type {any} */
	let savingToLibrary = $state(false);
	/** @type {any} */
	let libraryActionPending = $state({});

	/** @type {any} */
	let aiPromptInput = $state('');
	/** @type {HTMLTextAreaElement | null} */
	let aiPromptTextareaEl = $state(null);
	/** @type {any} */
	let aiToneId = $state(AI_TONE_OPTIONS[0].id);
	/** @type {any} */
	let aiStyleId = $state(IMAGE_STYLE_PRESETS[0]?.id ?? 'comic_house');
	/** @type {any} */
	let aiImageModelId = $state(DEFAULT_SOCIAL_IMAGE_GENERATION_MODEL_ID);
	/** @type {any} */
	let aiConversation = $state([]);
	/** @type {any} */
	let aiGeneratedImages = $state([]);
	/** @type {any} */
	let aiSelectedImageUrl = $state('');
	/** @type {any} */
	let generatingAi = $state(false);
	/** @type {any} */
	let groupProfile = $state(null);
	/** @type {any} */
	let aiSelectedStateCode = $state('');
	/** @type {any} */
	let aiSelectedBikeVibeId = $state('');
	let aiDraftOpen = $state(false);
	/** @type {any} */
	const composerPreviewHasImage = $derived.by(() => Boolean(getDraftPreviewImage()?.url));
	/** @type {any} */
	const composerPreviewExpandedEffective = $derived.by(
		() => composerPreviewExpanded && composerPreviewHasImage
	);

	function serializeComposerSnapshot() {
		return JSON.stringify({
			caption: String(composerCaption ?? ''),
			postTarget: normalizePostTarget(composerPostTarget),
			platforms: Array.isArray(composerPlatforms) ? [...composerPlatforms].sort() : [],
			media: Array.isArray(composerMedia) ? composerMedia : [],
			scheduledFor: String(composerScheduledFor ?? ''),
			aiPrompt: String(composerAiPrompt ?? ''),
			aiAddPageText: Boolean(composerAiAddPageText),
			contentLibraryItemId: String(composerContentLibraryItemId ?? ''),
			queuedMediaCount: Array.isArray(queuedMediaFiles) ? queuedMediaFiles.length : 0
		});
	}

	const isComposerDirty = $derived(
		composerModalOpen &&
			!composerReadOnly &&
			Boolean(savedComposerSnapshot) &&
			serializeComposerSnapshot() !== savedComposerSnapshot
	);

	let leaveConfirmOpen = $state(false);
	const unsavedNavigationGuard = createUnsavedNavigationGuard({
		isDirty: () => isComposerDirty && !submittingIntent,
		navigate: (target) => goto(target),
		onOpenChange: (open) => {
			leaveConfirmOpen = open;
		}
	});

	beforeNavigate((navigation) => {
		unsavedNavigationGuard.handleBeforeNavigate(navigation);
	});
	/** @type {any} */
	const mobilePreviewOpenEffective = $derived.by(
		() => mobilePreviewOpen && composerPreviewHasImage
	);
	/** @type {any} */
	const selectedAiStyle = $derived.by(
		() => IMAGE_STYLE_PRESETS.find((preset) => preset.id === aiStyleId) ?? null
	);
	/** @type {any} */
	const selectedAiTone = $derived.by(
		() => AI_TONE_OPTIONS.find((option) => option.id === aiToneId) ?? AI_TONE_OPTIONS[0]
	);
	/** @type {any} */
	const minimumSchedulableDate = $derived.by(() => nextSchedulableDate(new Date()));
	/** @type {any} */
	const minimumSchedulableInputValue = $derived.by(() =>
		formatLocalDateTimeInput(minimumSchedulableDate)
	);

	/** @type {any} */
	const connectedPlatforms = $derived.by(() =>
		accounts
			.filter((account) => account?.status === 'active' && typeof account?.platform === 'string')
			.map((account) => account.platform)
	);

	/** @type {any} */
	const effectiveScheduleBucket = $derived.by(() => {
		if (!composerScheduledFor) return null;
		const parsed = new Date(composerScheduledFor);
		if (Number.isNaN(parsed.getTime())) return null;
		const rounded = new Date(parsed);
		rounded.setSeconds(0, 0);
		const minutes = rounded.getMinutes();
		const remainder = minutes % 15;
		if (remainder !== 0) {
			rounded.setMinutes(minutes + (15 - remainder));
		}
		return rounded;
	});

	/** @type {any} */
	const scheduledPosts = $derived.by(() =>
		posts
			.map((post) => {
				if (!CALENDAR_STATUSES.has(normalizeStatus(post?.status))) return null;
				const scheduledAt = parsePostDate(post?.scheduled_for);
				if (!scheduledAt) return null;
				return { ...post, _scheduledAt: scheduledAt };
			})
			.filter(Boolean)
			.sort((a, b) => a._scheduledAt - b._scheduledAt)
	);

	/** @type {any} */
	const postsByScheduleDay = $derived.by(() =>
		scheduledPosts.reduce((acc, post) => {
			const key = toDateKey(post._scheduledAt);
			if (!key) return acc;
			(acc[key] ??= []).push(post);
			return acc;
		}, {})
	);

	/** @type {any} */
	const monthMatrix = $derived(buildMonthGrid(calendarReference, postsByScheduleDay, toDateKey));
	/** @type {any} */
	const weekDays = $derived(buildWeekDays(calendarReference, postsByScheduleDay));
	/** @type {any} */
	const weekRows = $derived.by(() =>
		CALENDAR_HOURS.map((hour) => ({
			hour,
			slots: weekDays.map((day) => {
				const slotDate = new Date(day.date);
				slotDate.setHours(hour, 0, 0, 0);
				const postsInHour = scheduledPosts.filter((entry) => {
					const date = entry?._scheduledAt;
					return date && isSameDay(date, day.date) && date.getHours() === hour;
				});
				return { day, date: slotDate, posts: postsInHour };
			})
		}))
	);
	/** @type {any} */
	const daySlots = $derived(buildDaySlots(calendarReference, scheduledPosts));
	/** @type {any} */
	const mobileMonthDays = $derived.by(() => {
		const today = new Date();
		today.setHours(0, 0, 0, 0);
		const weekWithToday = monthMatrix.find((week) =>
			week.some((entry) => entry.date.toDateString() === today.toDateString())
		);
		if (weekWithToday) return weekWithToday;
		const weekWithPosts = monthMatrix.find((week) => week.some((entry) => entry.items.length > 0));
		return weekWithPosts ?? monthMatrix[0] ?? [];
	});

	/** @type {any} */
	const calendarHeaderText = $derived.by(() =>
		new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(calendarReference)
	);

	/** @type {any} */
	const weekHeaderText = $derived.by(() => {
		const week = weekDays;
		if (!week.length) return '';
		const start = week[0].date;
		const end = week[6].date;
		const startLabel = new Intl.DateTimeFormat(undefined, {
			month: 'short',
			day: 'numeric'
		}).format(start);
		const endLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(
			end
		);
		return `${startLabel} - ${endLabel}`;
	});

	/** @type {any} */
	const upcomingCards = $derived.by(() =>
		posts
			.filter((post) => UPCOMING_CARD_STATUSES.has(normalizeStatus(post?.status)))
			.sort((a, b) => {
				const aDate = resolvePostDate(a)?.getTime() ?? Number.MAX_SAFE_INTEGER;
				const bDate = resolvePostDate(b)?.getTime() ?? Number.MAX_SAFE_INTEGER;
				return aDate - bDate;
			})
	);

	/** @type {any} */
	const hasConnectedAccounts = $derived.by(() =>
		accounts.some((account) => account?.status === 'active')
	);

	/** @type {any} */
	const groupedComments = $derived.by(() => {
		/** @type {any} */
		const groups = [];
		const postMap = new Map();

		for (const comment of comments) {
			const post = comment.linked_post;
			const postId = post?.id || 'unlinked';

			if (!postMap.has(postId)) {
				/** @type {any} */
				const group = {
					post,
					comments: []
				};
				postMap.set(postId, group);
				groups.push(group);
			}

			postMap.get(postId).comments.push(comment);
		}

		return groups;
	});

	/** @type {any} */
	const commentsPageStart = $derived.by(() => (commentsTotal > 0 ? commentsOffset + 1 : 0));
	/** @type {any} */
	const commentsPageEnd = $derived.by(() =>
		commentsTotal > 0 ? Math.min(commentsOffset + comments.length, commentsTotal) : 0
	);
	/** @type {any} */
	const hasPreviousCommentsPage = $derived.by(() => commentsOffset > 0);
	/** @type {any} */
	const hasNextCommentsPage = $derived.by(() => commentsOffset + comments.length < commentsTotal);

	/** @type {any} */
	const shouldShowConnectionsPanel = $derived.by(
		() => socialConnectionsResolved && (!hasConnectedAccounts || showConnectionsPanel)
	);
	/** @type {any} */
	const savedDisconnectedCount = $derived.by(() => posts.length + contentLibrary.length);
	/** @type {any} */
	const hasSavedDisconnectedContent = $derived.by(() => savedDisconnectedCount > 0);
	/** @type {any} */
	const filteredLibraryItems = $derived.by(() => {
		if (contentLibraryFilter === 'all') return contentLibrary;
		return contentLibrary.filter((item) => {
			const usage = item?.usage || {};
			if (contentLibraryFilter === 'posted') return usage.posted === true;
			if (contentLibraryFilter === 'scheduled') return usage.scheduled === true;
			return (
				usage.posted !== true && usage.scheduled !== true && Number(usage.usage_count || 0) === 0
			);
		});
	});

	$effect(() => {
		const connectedSet = new Set(connectedPlatforms);
		if (!connectedSet.size) {
			if (composerPlatforms.length) composerPlatforms = [];
			return;
		}
		const filtered = composerPlatforms.filter((platform) => connectedSet.has(platform));
		if (filtered.length !== composerPlatforms.length) {
			composerPlatforms = filtered;
		}
	});

	$effect(() => {
		if (!composerPreviewHasImage && mobilePreviewOpen) {
			mobilePreviewOpen = false;
			composerPreviewExpanded = false;
		}
	});

	onMount(() => {
		if (canManageSocial) {
			void loadDashboard();
		}
		/** @param {BeforeUnloadEvent} event */
		const warn = (event) => {
			if (!isComposerDirty || submittingIntent) return;
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});

	$effect(() => {
		if (!groupProfile && group) {
			groupProfile = group;
		}
	});

	function buildSocialArtworkContext() {
		return {
			name: groupProfile?.name || group?.name || '',
			tagline: groupProfile?.tagline || group?.tagline || '',
			description: composerCaption || groupProfile?.description || group?.description || '',
			groupState: groupProfile?.state_region || group?.state_region || '',
			groupLocation: [
				groupProfile?.city || group?.city,
				groupProfile?.state_region || group?.state_region,
				groupProfile?.country || group?.country
			]
				.filter(Boolean)
				.join(', ')
		};
	}

	/**
	 * @param {any} value
	 */
	function normalizeStatus(value) {
		if (!value) return '';
		return String(value).trim().toLowerCase();
	}

	/**
	 * @param {any} value
	 */
	function parsePostDate(value) {
		if (!value) return null;
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? null : date;
	}

	/**
	 * @param {any} post
	 */
	function resolvePostDate(post) {
		return (
			parsePostDate(post?.scheduled_for) ||
			parsePostDate(post?.published_at) ||
			parsePostDate(post?.updated_at) ||
			parsePostDate(post?.created_at)
		);
	}

	/**
	 * @param {any} date
	 */
	function toDateKey(date) {
		if (!date) return '';
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, '0');
		const day = String(date.getDate()).padStart(2, '0');
		return `${year}-${month}-${day}`;
	}

	/**
	 * @param {any} date
	 */
	function startOfWeek(date) {
		const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate());
		dayStart.setDate(dayStart.getDate() - dayStart.getDay());
		return dayStart;
	}

	/**
	 * @param {any} date
	 * @param {any} delta
	 */
	function addDays(date, delta) {
		const next = new Date(date);
		next.setDate(next.getDate() + delta);
		return next;
	}

	/**
	 * @param {any} a
	 * @param {any} b
	 */
	function isSameDay(a, b) {
		return (
			a.getFullYear() === b.getFullYear() &&
			a.getMonth() === b.getMonth() &&
			a.getDate() === b.getDate()
		);
	}

	/**
	 * @param {any} date
	 */
	function formatLocalDateTimeInput(date) {
		const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
		return local.toISOString().slice(0, 16);
	}

	/**
	 * @param {any} date
	 */
	function roundToQuarterHour(date) {
		const snapped = new Date(date);
		snapped.setSeconds(0, 0);
		const remainder = snapped.getMinutes() % 15;
		if (remainder !== 0) snapped.setMinutes(snapped.getMinutes() + (15 - remainder));
		return snapped;
	}

	/**
	 * @param {any} [reference]
	 */
	function nextSchedulableDate(reference = new Date()) {
		return roundToQuarterHour(new Date(reference.getTime() + 1000));
	}

	/**
	 * @param {any} date
	 * @param {any} [hour]
	 */
	function defaultSlotForDay(date, hour = 9) {
		const slot = new Date(date);
		slot.setHours(hour, 0, 0, 0);
		return slot;
	}

	function resetComposerDraftState() {
		editingPostId = '';
		composerSourceStatus = '';
		composerCaption = '';
		composerPostTarget = 'page';
		composerPlatforms = [...new Set([...connectedPlatforms])];
		composerMedia = [];
		composerAiPrompt = '';
		composerAiAddPageText = false;
		composerContentLibraryItemId = '';
		queuedMediaFiles = [];
		aiGeneratedImages = [];
		aiSelectedImageUrl = '';
		aiDraftOpen = false;
		mobilePreviewOpen = false;
	}

	/**
	 * @param {any} [prefillDate]
	 * @param {any} [options]
	 */
	function openComposerModal(prefillDate = null, options = {}) {
		const sourcePost = options?.post && typeof options.post === 'object' ? options.post : null;
		if (sourcePost && isReadOnlyPost(sourcePost)) {
			openPublishedPostModal(sourcePost);
			return;
		}
		clearFeedback();
		composerReadOnly = false;
		composerPreviewExpanded = false;
		mobilePreviewOpen = false;
		aiDraftOpen = false;
		aiPromptInput = '';
		aiConversation = [];
		queuedMediaFiles = [];
		aiGeneratedImages = [];
		aiSelectedImageUrl = '';
		if (sourcePost) {
			const connectedSet = new Set(connectedPlatforms);
			editingPostId = sourcePost?.id ? String(sourcePost.id) : '';
			composerSourceStatus = normalizeStatus(sourcePost?.status);
			composerCaption = sourcePost?.caption || '';
			composerPostTarget = normalizePostTarget(sourcePost?.post_target);
			composerPlatforms = Array.isArray(sourcePost?.platforms)
				? sourcePost.platforms.filter((platform) => connectedSet.has(platform))
				: [];
			composerMedia = Array.isArray(sourcePost?.media) ? [...sourcePost.media] : [];
			composerAiPrompt = sourcePost?.ai_prompt || '';
			composerAiAddPageText = sourcePost?.ai_add_page_text === true;
			composerContentLibraryItemId = sourcePost?.content_library_item_id || '';
			const scheduledDate = parsePostDate(sourcePost?.scheduled_for);
			if (scheduledDate) {
				composerScheduledFor = formatLocalDateTimeInput(scheduledDate);
			} else if (prefillDate instanceof Date && !Number.isNaN(prefillDate.getTime())) {
				const snapped = roundToQuarterHour(prefillDate);
				composerScheduledFor = formatLocalDateTimeInput(snapped);
			} else {
				const next = nextSchedulableDate();
				composerScheduledFor = formatLocalDateTimeInput(next);
			}
		} else {
			resetComposerDraftState();
			const slotDate =
				prefillDate instanceof Date && !Number.isNaN(prefillDate.getTime())
					? roundToQuarterHour(prefillDate)
					: nextSchedulableDate();
			composerScheduledFor = formatLocalDateTimeInput(slotDate);
		}
		if (!composerModalOpen) {
			composerReturnFocusEl =
				typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		}
		savedComposerSnapshot = serializeComposerSnapshot();
		composerModalOpen = true;
	}

	/**
	 * @param {any} [options]
	 */
	function closeComposerModal(options = {}) {
		const isEventArg = typeof Event !== 'undefined' && options instanceof Event;
		const force = !isEventArg && options?.force === true;
		if (!force && isComposerDirty && !submittingIntent) {
			const triggerEl =
				!isEventArg && options?.triggerEl instanceof HTMLElement
					? options.triggerEl
					: isEventArg && options.currentTarget instanceof HTMLElement
						? options.currentTarget
						: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
			openConfirmDialog({
				title: 'Discard unsaved post changes?',
				description: 'Your unsaved edits in the post composer will be lost.',
				confirmLabel: 'Discard changes',
				cancelLabel: 'Keep editing',
				tone: 'warning',
				returnFocusEl: triggerEl,
				onConfirm: () => {
					closeComposerModal({ force: true });
				}
			});
			return false;
		}
		const wasOpen = composerModalOpen || Boolean(composerDialog?.open);
		const returnFocusEl = composerReturnFocusEl;
		composerReturnFocusEl = null;
		savedComposerSnapshot = '';
		composerModalOpen = false;
		if (composerDialog?.open) composerDialog.close();
		unlockComposerScroll();
		composerReadOnly = false;
		editingPostId = '';
		composerSourceStatus = '';
		composerPreviewExpanded = false;
		mobilePreviewOpen = false;
		aiDraftOpen = false;
		aiPromptInput = '';
		aiConversation = [];
		queuedMediaFiles = [];
		if (wasOpen) {
			void tick().then(() => {
				restoreDialogFocus(returnFocusEl, ['.social-header button', 'main button', 'button']);
			});
		}
		return true;
	}

	/**
	 * @param {Event} event
	 */
	function handleComposerDialogCancel(event) {
		event.preventDefault();
		closeComposerModal();
	}

	/**
	 * @param {any} post
	 */
	function openPublishedPostModal(post) {
		clearFeedback();
		composerReadOnly = true;
		editingPostId = '';
		composerSourceStatus = normalizeStatus(post?.status) || 'published';
		composerPreviewExpanded = false;
		mobilePreviewOpen = false;
		aiDraftOpen = false;
		composerCaption = post?.caption || '';
		composerPostTarget = normalizePostTarget(post?.post_target);
		composerPlatforms = Array.isArray(post?.platforms) ? [...post.platforms] : [];
		composerMedia = Array.isArray(post?.media) ? [...post.media] : [];
		composerScheduledFor = '';
		composerAiPrompt = post?.ai_prompt || '';
		composerAiAddPageText = post?.ai_add_page_text === true;
		composerContentLibraryItemId = post?.content_library_item_id || '';
		queuedMediaFiles = [];
		aiGeneratedImages = [];
		aiSelectedImageUrl = '';
		if (!composerModalOpen) {
			composerReturnFocusEl =
				typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		}
		savedComposerSnapshot = '';
		composerModalOpen = true;
	}

	function toggleComposerPreviewExpanded() {
		if (!composerPreviewHasImage) {
			composerPreviewExpanded = false;
			return;
		}
		composerPreviewExpanded = !composerPreviewExpanded;
	}

	function closeMobilePreview() {
		mobilePreviewOpen = false;
		composerPreviewExpanded = false;
	}

	function toggleMobilePreview() {
		if (!composerPreviewHasImage) return;
		mobilePreviewOpen = !mobilePreviewOpen;
		if (!mobilePreviewOpen) {
			composerPreviewExpanded = false;
		}
	}

	/**
	 * @param {any} date
	 * @param {any} [hour]
	 */
	function handleCalendarSlotClick(date, hour = 9) {
		const slot = defaultSlotForDay(date, hour);
		openComposerModal(slot);
	}

	/**
	 * @param {any} reference
	 * @param {any} lookup
	 */
	function buildWeekDays(reference, lookup) {
		const weekStart = startOfWeek(reference);
		return Array.from({ length: 7 }, (_, index) => {
			const date = addDays(weekStart, index);
			const key = toDateKey(date);
			return {
				date,
				key,
				posts: key && lookup[key] ? lookup[key] : []
			};
		});
	}

	/**
	 * @param {any} reference
	 * @param {any} scheduledEntries
	 */
	function buildDaySlots(reference, scheduledEntries) {
		return CALENDAR_HOURS.map((hour) => {
			const slot = new Date(reference);
			slot.setHours(hour, 0, 0, 0);
			const postsInHour = scheduledEntries.filter((entry) => {
				const date = entry?._scheduledAt;
				return date && isSameDay(date, reference) && date.getHours() === hour;
			});
			return { hour, date: slot, posts: postsInHour };
		});
	}

	/**
	 * @param {any} offset
	 */
	function shiftCalendar(offset) {
		const next = new Date(calendarReference);
		if (calendarView === 'day') next.setDate(next.getDate() + offset);
		else if (calendarView === 'week') next.setDate(next.getDate() + offset * 7);
		else next.setMonth(next.getMonth() + offset);
		calendarReference = next;
	}

	function resetCalendarToToday() {
		calendarReference = new Date();
	}

	/**
	 * @param {any} hour
	 */
	function formatHourLabel(hour) {
		const date = new Date();
		date.setHours(hour, 0, 0, 0);
		return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
	}

	/**
	 * @param {any} date
	 */
	function formatCalendarDayHeading(date) {
		return new Intl.DateTimeFormat(undefined, {
			weekday: 'short',
			month: 'short',
			day: 'numeric'
		}).format(date);
	}

	function getDraftPreviewImage() {
		const selectedAiImage =
			aiGeneratedImages.find((entry) => entry?.url && entry.url === aiSelectedImageUrl) || null;
		return selectedAiImage || composerMedia[0] || null;
	}

	/**
	 * @param {any} platform
	 */
	function platformLabel(platform) {
		if (platform === 'instagram') return 'Instagram';
		return 'Facebook';
	}

	/**
	 * @param {any} value
	 */
	function normalizePostTarget(value) {
		return String(value || '')
			.trim()
			.toLowerCase() === 'story'
			? 'story'
			: 'page';
	}

	/**
	 * @param {any} value
	 */
	function postTargetLabel(value) {
		return normalizePostTarget(value) === 'story' ? 'Story' : 'Page';
	}

	/**
	 * @param {any} value
	 */
	function postTargetClass(value) {
		return normalizePostTarget(value) === 'story'
			? 'inline-flex items-center rounded-full border border-warning-400/60 bg-warning-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-surface-950 dark:text-warning-200'
			: 'inline-flex items-center rounded-full border border-surface-500/50 bg-surface-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-surface-900-100';
	}

	function composerAspectRatio() {
		return normalizePostTarget(composerPostTarget) === 'story' ? '9:16' : '4:5';
	}

	function isComposerStoryTarget() {
		return normalizePostTarget(composerPostTarget) === 'story';
	}

	/**
	 * @param {any} value
	 */
	function formatDateTime(value) {
		if (!value) return 'Not set';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return 'Not set';
		return new Intl.DateTimeFormat(undefined, {
			dateStyle: 'medium',
			timeStyle: 'short'
		}).format(date);
	}

	/**
	 * @param {any} value
	 * @param {any} [maxLength]
	 */
	function captionPreview(value, maxLength = 180) {
		const text = String(value || '').trim();
		if (!text) return 'No caption provided.';
		if (text.length <= maxLength) return text;
		return `${text.slice(0, maxLength - 1)}…`;
	}

	/**
	 * @param {any} comment
	 */
	function commentAuthorLabel(comment) {
		const primary = String(comment?.author_name || comment?.author_username || '').trim();
		if (primary) return primary;
		const rawName = String(comment?.raw_payload?.comment?.from?.name || '').trim();
		if (rawName) return rawName;
		const rawId = String(comment?.raw_payload?.comment?.from?.id || '').trim();
		if (rawId) {
			return comment?.platform === 'facebook' ? `Facebook user (${rawId})` : rawId;
		}
		return comment?.platform === 'facebook' ? 'Facebook user' : 'Commenter';
	}

	/**
	 * @param {any} platform
	 */
	function getPlatformIcon(platform) {
		return platform === 'instagram' ? BrandInstagram : BrandFacebook;
	}

	/**
	 * @param {any} platform
	 */
	function getPlatformColor(platform) {
		return platform === 'instagram'
			? 'from-pink-500 via-purple-500 to-orange-500'
			: 'from-blue-600 to-blue-500';
	}

	/**
	 * @param {any} value
	 */
	function formatRelativeTime(value) {
		if (!value) return '';
		/** @type {any} */
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return '';
		/** @type {any} */
		const now = new Date();
		/** @type {any} */
		const diffMs = now - date;
		const diffSecs = Math.floor(diffMs / 1000);
		const diffMins = Math.floor(diffSecs / 60);
		const diffHours = Math.floor(diffMins / 60);
		const diffDays = Math.floor(diffHours / 24);

		if (diffSecs < 60) return 'Just now';
		if (diffMins < 60) return `${diffMins}m ago`;
		if (diffHours < 24) return `${diffHours}h ago`;
		if (diffDays < 7) return `${diffDays}d ago`;
		return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
	}

	/**
	 * @param {any} status
	 */
	function getReplyStatusClass(status) {
		switch (normalizeStatus(status)) {
			case 'sent':
			case 'published':
				return 'text-success-400 bg-success-500/10 border-success-500/20';
			case 'failed':
				return 'text-error-400 bg-error-500/10 border-error-500/20';
			case 'pending':
			case 'sending':
				return 'text-warning-400 bg-warning-500/10 border-warning-500/20';
			default:
				return 'text-surface-400 bg-surface-500/10 border-surface-500/20';
		}
	}

	/**
	 * @param {any} post
	 */
	function postPrimaryImageUrl(post) {
		const media = Array.isArray(post?.media) ? post.media : [];
		const first = media[0];
		if (typeof first === 'string') return first.trim();
		if (first && typeof first === 'object') {
			const url = String(first.url || first.public_url || first.src || '').trim();
			if (url) return url;
		}
		return '';
	}

	/**
	 * @param {any} status
	 */
	function getStatusColor(status) {
		switch (normalizeStatus(status)) {
			case 'published':
				return 'bg-success-500';
			case 'scheduled':
			case 'queued':
				return 'bg-primary-500';
			case 'publishing':
				return 'bg-warning-500';
			case 'failed':
				return 'bg-error-500';
			default:
				return 'bg-surface-500';
		}
	}

	/**
	 * @param {any} post
	 */
	function formatTimeAgo(post) {
		const status = normalizeStatus(post?.status);
		if (status === 'scheduled' || status === 'queued') {
			/** @type {any} */
			const date = parsePostDate(post?.scheduled_for);
			if (!date) return 'Not scheduled';
			/** @type {any} */
			const now = new Date();
			/** @type {any} */
			const diffMs = date - now;
			const diffMins = Math.floor(diffMs / 60000);
			const diffHours = Math.floor(diffMins / 60);
			const diffDays = Math.floor(diffHours / 24);

			if (diffMins < 0) return 'Overdue';
			if (diffMins < 60) return `in ${diffMins}m`;
			if (diffHours < 24) return `in ${diffHours}h`;
			if (diffDays < 7) return `in ${diffDays}d`;
			return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
		}
		return formatRelativeTime(post?.updated_at || post?.created_at);
	}

	/**
	 * @param {any} post
	 */
	function isReadOnlyPost(post) {
		const status = normalizeStatus(post?.status);
		return status === 'published' || status === 'publishing';
	}

	/**
	 * @param {any} item
	 */
	function libraryUsageLabel(item) {
		const usage = item?.usage || {};
		const count = Number(usage.usage_count || 0);
		if (count <= 0) return 'Unused';
		const base = `Used ${count} time${count === 1 ? '' : 's'}`;
		if (usage.posted) return `${base} (Posted)`;
		if (usage.scheduled) return `${base} (Scheduled)`;
		if (usage.draft) return `${base} (Draft)`;
		return base;
	}

	/**
	 * @param {any} post
	 */
	function calendarPostClass(post) {
		const status = normalizeStatus(post?.status);
		if (status === 'published') {
			return 'bg-surface-500/10 text-surface-700-300 opacity-70';
		}
		if (status === 'failed') {
			return 'border-l-4 border-error-500 bg-error-500/10 text-error-700-300';
		}
		if (status === 'publishing') {
			return 'bg-warning-500/10 text-surface-950 dark:text-warning-200';
		}
		return 'bg-secondary-500/10 text-secondary-800-200';
	}

	/**
	 * @param {any} post
	 */
	function handleCalendarPostClick(post) {
		if (isReadOnlyPost(post)) {
			openPublishedPostModal(post);
			return;
		}
		openComposerModal(post?._scheduledAt || resolvePostDate(post) || new Date(), { post });
	}

	/**
	 * @param {any} post
	 */
	function openUpcomingCard(post) {
		if (!post?.id) return;
		if (postActionPending[post.id]) return;
		if (isReadOnlyPost(post)) {
			openPublishedPostModal(post);
			return;
		}
		openComposerModal(resolvePostDate(post) || new Date(), { post });
	}

	/**
	 * @param {any} platform
	 */
	function accountByPlatform(platform) {
		return accounts.find((account) => account?.platform === platform) || null;
	}

	function activeConnectedPlatforms() {
		return accounts
			.filter((account) => account?.status === 'active')
			.map((account) =>
				String(account.platform || '')
					.trim()
					.toLowerCase()
			)
			.filter(Boolean);
	}

	/**
	 * @param {any} platform
	 */
	function pendingByPlatform(platform) {
		return pendingConnections.find((entry) => entry?.provider === platform) || null;
	}

	/**
	 * @param {any} platform
	 */
	function accountStatusSummary(platform) {
		const account = accountByPlatform(platform);
		if (!account) return 'Not connected';
		if (account.status === 'active') {
			const label = account.account_name || account.username || 'Connected account';
			return `Connected: ${label}`;
		}
		if (account.status === 'revoked') return 'Disconnected';
		if (account.status === 'expired') return 'Token expired. Reconnect required.';
		if (account.status === 'error') return 'Connection error. Reconnect required.';
		return `Status: ${account.status}`;
	}

	/**
	 * @param {any} platform
	 */
	function shouldReconnect(platform) {
		const status = accountByPlatform(platform)?.status;
		return status === 'revoked' || status === 'expired' || status === 'error';
	}

	/**
	 * @param {any} platform
	 */
	function isConnected(platform) {
		return accountByPlatform(platform)?.status === 'active';
	}

	/**
	 * @param {any} platform
	 */
	function toggleComposerPlatform(platform) {
		if (composerPlatforms.includes(platform)) {
			composerPlatforms = composerPlatforms.filter((value) => value !== platform);
			return;
		}
		composerPlatforms = [...composerPlatforms, platform];
	}

	function snapScheduledInput() {
		if (!composerScheduledFor) return;
		const parsed = new Date(composerScheduledFor);
		if (Number.isNaN(parsed.getTime())) return;
		const minimumDate = nextSchedulableDate();
		const snapped = roundToQuarterHour(parsed);
		const effectiveDate = snapped.getTime() < minimumDate.getTime() ? minimumDate : snapped;
		composerScheduledFor = formatLocalDateTimeInput(effectiveDate);
	}

	function needsComposerFocusRecovery() {
		if (typeof document === 'undefined') return false;
		const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		return (
			!activeEl ||
			activeEl === document.body ||
			activeEl === composerDialog ||
			!activeEl.isConnected
		);
	}

	/**
	 * @param {any} index
	 */
	async function removeMediaItem(index) {
		if (composerReadOnly) return;
		const removed = composerMedia[index];
		const removedUrl = String(removed?.url || '').trim();
		const nextComposerMedia = composerMedia.filter((_, i) => i !== index);
		composerMedia = nextComposerMedia;
		if (removedUrl) {
			const nextAiGeneratedImages = aiGeneratedImages.filter((entry) => entry?.url !== removedUrl);
			aiGeneratedImages = nextAiGeneratedImages;
			if (aiSelectedImageUrl === removedUrl) {
				aiSelectedImageUrl = nextAiGeneratedImages[0]?.url || nextComposerMedia[0]?.url || '';
			}
		}
		await tick();
		if (!needsComposerFocusRecovery()) return;
		const root = composerDialog instanceof HTMLElement ? composerDialog : document;
		const remainingButtons = Array.from(
			root.querySelectorAll('button.media-thumb__remove:not(:disabled)')
		);
		if (remainingButtons.length > 0) {
			const numericIndex = Number(index);
			const nextIndex = Math.max(
				0,
				Math.min(Number.isFinite(numericIndex) ? numericIndex : 0, remainingButtons.length - 1)
			);
			const target = remainingButtons[nextIndex];
			if (target instanceof HTMLElement) {
				target.focus({ preventScroll: true });
				return;
			}
		}
		const uploadTrigger =
			root.querySelector('[data-focus-key="composer-media-upload"]:not(:disabled)') ||
			document.getElementById('composer-media-input');
		if (uploadTrigger instanceof HTMLElement && uploadTrigger.isConnected) {
			uploadTrigger.focus({ preventScroll: true });
		}
	}

	/**
	 * @param {any} item
	 */
	function setComposerPrimaryMedia(item) {
		const url = String(item?.url || '').trim();
		if (!url) return;
		const remaining = composerMedia.filter((entry) => String(entry?.url || '').trim() !== url);
		composerMedia = [item, ...remaining];
	}

	/**
	 * @param {any} item
	 */
	function rememberGeneratedImage(item) {
		const url = String(item?.url || '').trim();
		if (!url) return;
		aiGeneratedImages = [
			item,
			...aiGeneratedImages.filter((entry) => String(entry?.url || '').trim() !== url)
		];
		aiSelectedImageUrl = url;
		setComposerPrimaryMedia(item);
	}

	/**
	 * @param {any} item
	 */
	function selectGeneratedImage(item) {
		const url = String(item?.url || '').trim();
		if (!url) return;
		aiSelectedImageUrl = url;
		setComposerPrimaryMedia(item);
	}

	/**
	 * @param {any} url
	 */
	async function removeGeneratedImage(url) {
		const targetUrl = String(url || '').trim();
		if (!targetUrl || composerReadOnly) return;
		const removedIndex = aiGeneratedImages.findIndex(
			(entry) => String(entry?.url || '').trim() === targetUrl
		);
		const nextAiGeneratedImages = aiGeneratedImages.filter(
			(entry) => String(entry?.url || '').trim() !== targetUrl
		);
		const nextComposerMedia = composerMedia.filter(
			(entry) => String(entry?.url || '').trim() !== targetUrl
		);
		aiGeneratedImages = nextAiGeneratedImages;
		composerMedia = nextComposerMedia;
		if (aiSelectedImageUrl === targetUrl) {
			aiSelectedImageUrl = nextAiGeneratedImages[0]?.url || nextComposerMedia[0]?.url || '';
		}
		await tick();
		if (!needsComposerFocusRecovery()) return;
		const root = composerDialog instanceof HTMLElement ? composerDialog : document;
		const remainingButtons = Array.from(
			root.querySelectorAll('button.ai-generated-history__icon-btn:not(:disabled)')
		);
		if (remainingButtons.length > 0) {
			const nextIndex = Math.max(
				0,
				Math.min(removedIndex < 0 ? 0 : removedIndex, remainingButtons.length - 1)
			);
			const target = remainingButtons[nextIndex];
			if (target instanceof HTMLElement) {
				target.focus({ preventScroll: true });
				return;
			}
		}
		if (
			aiPromptTextareaEl instanceof HTMLElement &&
			aiPromptTextareaEl.isConnected &&
			!aiPromptTextareaEl.hasAttribute('disabled')
		) {
			aiPromptTextareaEl.focus({ preventScroll: true });
		}
	}

	async function resetAiConversation() {
		aiPromptInput = '';
		aiConversation = [];
		await tick();
		if (!needsComposerFocusRecovery()) return;
		if (
			aiPromptTextareaEl instanceof HTMLElement &&
			aiPromptTextareaEl.isConnected &&
			!aiPromptTextareaEl.hasAttribute('disabled')
		) {
			aiPromptTextareaEl.focus({ preventScroll: true });
		}
	}

	/**
	 * @param {any} caption
	 */
	function buildAssistantReplyMessage(caption) {
		if (isComposerStoryTarget()) {
			return 'I updated the story draft image. Want any changes to the visual style or wording in the image?';
		}
		const trimmedCaption = String(caption || '').trim();
		if (!trimmedCaption) {
			return 'I updated the draft. Want any changes to the tone, wording, or image direction?';
		}
		return `Here’s a draft caption:\n\n${trimmedCaption}\n\nWant any changes to the tone, wording, or image direction?`;
	}

	/**
	 * @param {any} event
	 */
	function handleAiPromptKeydown(event) {
		if (event.key !== 'Enter' || event.shiftKey) return;
		event.preventDefault();
		void generateAiAssistedContent();
	}

	/**
	 * @param {any} mapName
	 * @param {any} key
	 * @param {any} value
	 */
	function setPending(mapName, key, value) {
		if (mapName === 'account') {
			accountActionPending = { ...accountActionPending, [key]: value };
			return;
		}
		if (mapName === 'post') {
			postActionPending = { ...postActionPending, [key]: value };
			return;
		}
		if (mapName === 'ai-reply') {
			aiReplyPending = { ...aiReplyPending, [key]: value };
			return;
		}
		replyPending = { ...replyPending, [key]: value };
	}

	function clearFeedback() {
		actionError = '';
		actionNotice = '';
	}

	/**
	 * @param {any} message
	 */
	function showActionError(message) {
		const text = String(message || 'Unable to complete this action.');
		actionError = text;
		toaster.error({ title: text });
	}

	/**
	 * @param {any} intent
	 */
	function requireComposerPlatformsForPublish(intent) {
		if (intent !== 'schedule' && intent !== 'publish_now') return true;
		if (composerPlatforms.length > 0) return true;
		showActionError('Select at least one network before scheduling or posting.');
		return false;
	}

	/**
	 * @param {any} intent
	 */
	function validateComposerPublishRequirements(intent) {
		if (!requireComposerPlatformsForPublish(intent)) return false;
		if (intent === 'schedule') {
			const minimumDate = nextSchedulableDate();
			const selectedDate = composerScheduledFor ? new Date(composerScheduledFor) : null;
			if (!selectedDate || Number.isNaN(selectedDate.getTime())) {
				showActionError('Choose a valid schedule date and time.');
				return false;
			}
			if (selectedDate.getTime() < minimumDate.getTime()) {
				showActionError(
					`Choose a time at or after the next publish window: ${formatDateTime(minimumDate)}.`
				);
				composerScheduledFor = formatLocalDateTimeInput(minimumDate);
				return false;
			}
		}
		if (normalizePostTarget(composerPostTarget) === 'story' && composerMedia.length === 0) {
			showActionError('Stories require at least one uploaded image.');
			return false;
		}
		if (composerPlatforms.includes('instagram') && composerMedia.length === 0) {
			showActionError('Instagram posts require at least one uploaded image.');
			return false;
		}
		return true;
	}

	function isBusy() {
		return (
			loading ||
			loadingPosts ||
			loadingLibrary ||
			Boolean(submittingIntent) ||
			savingToLibrary ||
			generatingAi ||
			syncingComments ||
			uploadingMedia
		);
	}

	/**
	 * @param {any} platform
	 */
	function connectHref(platform) {
		const redirectTo = `/groups/${slug}/manage/social`;
		return `/api/groups/${slug}/social/connect/${platform}?redirect_to=${encodeURIComponent(redirectTo)}`;
	}

	/**
	 * @param {any} url
	 * @param {any} [options]
	 */
	async function requestJson(url, options = {}) {
		const response = await fetch(url, options);
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			throw new Error(payload?.error || 'Request failed.');
		}
		return payload;
	}

	/**
	 * @param {any} [socialData]
	 */
	function hydrateSocialData(socialData = {}) {
		accounts = Array.isArray(socialData.accounts) ? socialData.accounts : [];
		pendingConnections = Array.isArray(socialData.pending_connections)
			? socialData.pending_connections
			: [];
		groupProfile =
			socialData.group && typeof socialData.group === 'object' ? socialData.group : groupProfile;
	}

	/**
	 * @param {any} [payload]
	 * @param {any} [fallbackOffset]
	 */
	function hydrateCommentsData(payload = {}, fallbackOffset = 0) {
		const rows = Array.isArray(payload?.comments)
			? payload.comments
			: Array.isArray(payload)
				? payload
				: [];
		comments = rows;
		const pagination = payload?.pagination || {};
		const parsedOffset = Number.parseInt(String(pagination.offset ?? fallbackOffset), 10);
		commentsOffset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;
		const parsedTotal = Number.parseInt(String(pagination.total ?? rows.length), 10);
		commentsTotal = Number.isFinite(parsedTotal) ? Math.max(0, parsedTotal) : rows.length;
	}

	/**
	 * @param {any} [offset]
	 */
	async function loadCommentsPage(offset = 0) {
		if (!slug) return;
		loadingComments = true;
		try {
			const safeOffset = Math.max(0, Number.parseInt(String(offset), 10) || 0);
			const payload = await requestJson(
				`/api/groups/${slug}/social/comments?limit=${COMMENTS_PAGE_SIZE}&offset=${safeOffset}`
			);
			hydrateCommentsData(payload?.data || {}, safeOffset);
		} catch (error) {
			showActionError(error?.message || 'Unable to load comments.');
		} finally {
			loadingComments = false;
		}
	}

	async function refreshPosts() {
		if (!slug) return;
		loadingPosts = true;
		try {
			const payload = await requestJson(`/api/groups/${slug}/social/posts?limit=120`);
			posts = Array.isArray(payload?.data) ? payload.data : [];
		} catch (error) {
			showActionError(error?.message || 'Unable to load posts.');
		} finally {
			loadingPosts = false;
		}
	}

	/**
	 * @param {any} [filter]
	 */
	async function loadContentLibrary(filter = contentLibraryFilter) {
		if (!slug) return;
		loadingLibrary = true;
		try {
			const safeFilter =
				filter === 'posted' || filter === 'scheduled' || filter === 'unused' ? filter : 'all';
			const payload = await requestJson(
				`/api/groups/${slug}/social/library?filter=${encodeURIComponent(safeFilter)}`
			);
			contentLibrary = Array.isArray(payload?.data) ? payload.data : [];
		} catch (error) {
			showActionError(error?.message || 'Unable to load content library.');
		} finally {
			loadingLibrary = false;
		}
	}

	async function loadDashboard() {
		if (!canManageSocial || !slug) return;
		clearFeedback();
		loadError = '';
		loading = true;
		try {
			const [socialPayload, postsPayload] = await Promise.all([
				requestJson(`/api/groups/${slug}/social`),
				requestJson(`/api/groups/${slug}/social/posts?limit=120`)
			]);
			const socialData = socialPayload?.data || {};
			hydrateSocialData(socialData);
			if (Array.isArray(postsPayload?.data)) {
				posts = postsPayload.data;
			} else if (Array.isArray(socialData.posts)) {
				posts = socialData.posts;
			} else {
				posts = [];
			}
			if (hasConnectedAccounts) {
				await loadCommentsPage(0);
			} else {
				comments = [];
				commentsTotal = 0;
				commentsOffset = 0;
				showConnectionsPanel = false;
				composerModalOpen = false;
			}
			await loadContentLibrary(contentLibraryFilter);
			if (hasConnectedAccounts && !autoCommentSyncStarted) {
				autoCommentSyncStarted = true;
				void syncComments({ silent: true, auto: true });
			}
		} catch (error) {
			loadError = error?.message || 'Unable to load social manager data.';
		} finally {
			socialConnectionsResolved = true;
			loading = false;
		}
	}

	async function syncAndRefreshStudio() {
		if (!canManageSocial || !slug || isBusy()) return;
		await loadDashboard();
		if (activeConnectedPlatforms().length > 0) {
			await syncComments({ silent: false, auto: false });
		}
	}

	async function saveComposerToLibrary() {
		if (!slug || composerReadOnly || savingToLibrary) return;
		if (!Array.isArray(composerMedia) || composerMedia.length === 0) {
			showActionError('Add at least one image before saving to the Content Library.');
			return;
		}
		clearFeedback();
		savingToLibrary = true;
		try {
			const storyTarget = isComposerStoryTarget();
			const payload = await requestJson(`/api/groups/${slug}/social/library`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					media: composerMedia,
					caption: storyTarget ? '' : composerCaption,
					post_target: normalizePostTarget(composerPostTarget),
					ai_prompt: composerAiPrompt || null,
					ai_add_page_text:
						normalizePostTarget(composerPostTarget) === 'page' && composerAiAddPageText
				})
			});
			if (payload?.data?.id) {
				composerContentLibraryItemId = String(payload.data.id);
			}
			actionNotice = 'Saved to Content Library.';
			await loadContentLibrary(contentLibraryFilter);
		} catch (error) {
			showActionError(error?.message || 'Unable to save to Content Library.');
		} finally {
			savingToLibrary = false;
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
	 *   onCancel?: () => void;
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
			returnFocusEl:
				config.returnFocusEl instanceof HTMLElement
					? config.returnFocusEl
					: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
						? document.activeElement
						: null,
			onConfirm: config.onConfirm,
			onCancel: typeof config.onCancel === 'function' ? config.onCancel : () => {}
		};
		confirmDialogOpen = true;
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
	 * }} config
	 * @returns {Promise<boolean>}
	 */
	function requestConfirmDecision(config) {
		return new Promise((resolve) => {
			let settled = false;
			/**
			 * @param {boolean} accepted
			 */
			const finish = (accepted) => {
				if (settled) return;
				settled = true;
				resolve(accepted);
			};
			openConfirmDialog({
				...config,
				onConfirm: () => finish(true),
				onCancel: () => finish(false)
			});
		});
	}

	/**
	 * @param {any} item
	 */
	function requestDeleteLibraryItemConfirmation(item) {
		const itemId = item?.id;
		if (!slug || !itemId || libraryActionPending[itemId]) return;
		openConfirmDialog({
			title: 'Delete library item permanently?',
			description:
				'This permanently deletes the item from your Content Library. This action cannot be undone.',
			details: [
				{ label: 'Post type', value: postTargetLabel(item?.post_target) },
				{ label: 'Usage', value: libraryUsageLabel(item) },
				{ label: 'Caption', value: captionPreview(item?.caption, 140) }
			],
			confirmLabel: 'Delete Item',
			busyLabel: 'Deleting…',
			tone: 'danger',
			onConfirm: () => deleteLibraryItem(itemId)
		});
	}

	/**
	 * @param {any} itemId
	 */
	async function deleteLibraryItem(itemId) {
		if (!slug || !itemId || libraryActionPending[itemId]) return;
		clearFeedback();
		libraryActionPending = { ...libraryActionPending, [itemId]: true };
		try {
			await requestJson(`/api/groups/${slug}/social/library/${itemId}`, {
				method: 'DELETE'
			});
			contentLibrary = contentLibrary.filter((entry) => entry?.id !== itemId);
			if (composerContentLibraryItemId === itemId) {
				composerContentLibraryItemId = '';
			}
			actionNotice = 'Content library item deleted.';
		} catch (error) {
			showActionError(error?.message || 'Unable to delete content library item.');
		} finally {
			libraryActionPending = { ...libraryActionPending, [itemId]: false };
		}
	}

	/**
	 * @param {any} item
	 */
	function applyLibraryItemToComposer(item) {
		if (!item || typeof item !== 'object') return;
		openComposerModal(nextSchedulableDate(), {
			post: {
				caption: item.caption || '',
				post_target: item.post_target || 'page',
				platforms: [...connectedPlatforms],
				media: Array.isArray(item.media) ? item.media : [],
				ai_prompt: item.ai_prompt || '',
				ai_add_page_text: item.ai_add_page_text === true,
				content_library_item_id: item.id || ''
			}
		});
		actionNotice = 'Loaded library content into composer.';
	}

	/**
	 * @param {any} event
	 */
	async function uploadLibraryFiles(event) {
		if (!slug) return;
		const input = event.currentTarget;
		const files = Array.from(input?.files || []);
		if (input && 'value' in input) {
			input.value = '';
		}
		if (!files.length) {
			showActionError('Select one or more images first.');
			return;
		}
		if (libraryUploading) {
			showActionError('A library upload is already in progress.');
			return;
		}

		clearFeedback();
		libraryUploading = true;
		libraryUploadFiles = files;
		try {
			const formData = new FormData();
			for (const file of files) {
				formData.append('files', file);
			}
			const payload = await requestJson(`/api/groups/${slug}/social/library`, {
				method: 'POST',
				body: formData
			});
			const created = payload?.data;
			actionNotice = created?.id
				? 'Images saved to content library.'
				: 'Content library entry saved.';
			libraryUploadFiles = [];
			await loadContentLibrary(contentLibraryFilter);
		} catch (error) {
			showActionError(error?.message || 'Unable to upload content library images.');
		} finally {
			libraryUploading = false;
			libraryUploadFiles = [];
		}
	}

	/**
	 * @param {any} platform
	 */
	function requestDisconnectConfirmation(platform) {
		if (!slug || !platform || accountActionPending[platform]) return;
		const account = accountByPlatform(platform);
		const label = platformLabel(platform);
		const accountName = account?.account_name || account?.username || 'Connected account';
		const isLastActiveAccount = activeConnectedPlatforms().length <= 1 && isConnected(platform);
		openConfirmDialog({
			title: `Disconnect ${label}?`,
			description: `Disconnecting revokes 3FP’s Meta OAuth access for this ${label} account.`,
			details: [
				{ label: 'Platform', value: label },
				{ label: 'Account', value: accountName }
			],
			warning: isLastActiveAccount
				? 'This is your last active social account. Disconnecting it will hide the publishing workspace until you reconnect a Facebook or Instagram account via Meta OAuth.'
				: '',
			confirmLabel: 'Disconnect',
			busyLabel: 'Disconnecting…',
			tone: 'danger',
			onConfirm: () => disconnectPlatform(platform)
		});
	}

	/**
	 * @param {any} platform
	 */
	async function disconnectPlatform(platform) {
		if (!slug) return;
		clearFeedback();
		setPending('account', platform, true);
		try {
			await requestJson(`/api/groups/${slug}/social/accounts/${platform}`, { method: 'DELETE' });
			actionNotice = `${platformLabel(platform)} disconnected.`;
			await loadDashboard();
		} catch (error) {
			showActionError(error?.message || 'Unable to disconnect account.');
		} finally {
			setPending('account', platform, false);
		}
	}

	/**
	 * @param {any} platform
	 * @param {any} pendingId
	 * @param {any} optionId
	 */
	async function selectPendingConnection(platform, pendingId, optionId) {
		if (!slug) return;
		const key = `${platform}:${optionId}`;
		clearFeedback();
		setPending('account', key, true);
		try {
			await requestJson(`/api/groups/${slug}/social/connect/${platform}/select`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pending_id: pendingId, option_id: optionId })
			});
			actionNotice = `${platformLabel(platform)} account connected.`;
			await loadDashboard();
		} catch (error) {
			showActionError(error?.message || 'Unable to complete account connection.');
		} finally {
			setPending('account', key, false);
		}
	}

	/**
	 * @param {any} [files]
	 * @param {any} [param1]
	 */
	async function uploadSelectedMediaFiles(files = [], { silentIfEmpty = false } = {}) {
		if (!slug) return;
		if (composerReadOnly) return;
		if (!Array.isArray(files) || files.length === 0) {
			if (!silentIfEmpty) showActionError('Select one or more images first.');
			return;
		}
		if (uploadingMedia) {
			showActionError('An upload is already in progress.');
			return;
		}
		clearFeedback();
		queuedMediaFiles = files;
		uploadingMedia = true;
		try {
			const formData = new FormData();
			for (const file of files) {
				formData.append('files', file);
			}
			const payload = await requestJson(`/api/groups/${slug}/social/assets`, {
				method: 'POST',
				body: formData
			});
			const uploaded = Array.isArray(payload?.data) ? payload.data : [];
			composerMedia = [...composerMedia, ...uploaded];
			queuedMediaFiles = [];
			actionNotice = `${uploaded.length} media file${uploaded.length === 1 ? '' : 's'} uploaded.`;
		} catch (error) {
			showActionError(error?.message || 'Unable to upload media files.');
		} finally {
			queuedMediaFiles = [];
			uploadingMedia = false;
		}
	}

	function requestComposerPublishConfirmation() {
		if (!slug || composerReadOnly || submittingIntent) return;
		if (!validateComposerPublishRequirements('publish_now')) return;
		const target = normalizePostTarget(composerPostTarget);
		openConfirmDialog({
			title: 'Publish post now?',
			description:
				'This post will be published live immediately. Publishing live cannot be undone.',
			details: [
				{
					label: 'Networks',
					value: composerPlatforms.map((platform) => platformLabel(platform)).join(', ')
				},
				{ label: 'Post type', value: postTargetLabel(target) },
				{
					label: 'Caption',
					value:
						target === 'story' ? 'Story image (no caption)' : captionPreview(composerCaption, 140)
				}
			],
			confirmLabel: 'Post Now',
			busyLabel: 'Publishing…',
			tone: 'primary',
			onConfirm: () => submitComposer('publish_now')
		});
	}

	/**
	 * @param {any} intent
	 */
	async function submitComposer(intent) {
		if (!slug) return;
		if (composerReadOnly) return;
		if (!validateComposerPublishRequirements(intent)) return;
		if (intent === 'schedule' && !composerScheduledFor) {
			showActionError('Choose a date and time before scheduling.');
			return;
		}
		clearFeedback();
		submittingIntent = intent;
		try {
			const storyTarget = isComposerStoryTarget();
			/** @type {any} */
			const payload = {
				intent,
				caption: storyTarget ? '' : composerCaption,
				post_target: normalizePostTarget(composerPostTarget),
				platforms: composerPlatforms,
				media: composerMedia,
				ai_prompt: composerAiPrompt,
				ai_add_page_text:
					normalizePostTarget(composerPostTarget) === 'page' && composerAiAddPageText,
				content_library_item_id: composerContentLibraryItemId || null
			};
			if (intent === 'schedule') {
				const scheduleDate = new Date(composerScheduledFor);
				if (Number.isNaN(scheduleDate.getTime())) {
					showActionError('Choose a valid schedule date and time.');
					return;
				}
				payload.scheduled_for = scheduleDate.toISOString();
			}
			const isEditing = Boolean(editingPostId);
			const endpoint = isEditing
				? `/api/groups/${slug}/social/posts/${editingPostId}`
				: `/api/groups/${slug}/social/posts`;
			const responsePayload = await requestJson(endpoint, {
				method: isEditing ? 'PATCH' : 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});
			const savedPost = responsePayload?.data;
			if (intent === 'save_draft' && savedPost?.id) {
				editingPostId = String(savedPost.id);
			}

			if (intent === 'save_draft') {
				actionNotice = 'Draft saved.';
			} else if (intent === 'schedule') {
				actionNotice = isEditing ? 'Post updated.' : 'Post scheduled.';
			} else {
				actionNotice = 'Publish started.';
			}

			await refreshPosts();
			await loadContentLibrary(contentLibraryFilter);
			savedComposerSnapshot = serializeComposerSnapshot();
			if (intent !== 'save_draft') {
				closeComposerModal({ force: true });
			}
		} catch (error) {
			showActionError(error?.message || 'Unable to save post.');
		} finally {
			submittingIntent = '';
		}
	}

	/**
	 * @param {any} generated
	 * @param {any} fallbackFileName
	 */
	function normalizeGeneratedSocialImage(generated, fallbackFileName) {
		const imageUrl = String(generated?.url || '').trim();
		if (!imageUrl) return null;
		const mimeType = String(generated?.mime_type || 'image/png').trim() || 'image/png';
		const extension = mimeType.includes('webp')
			? 'webp'
			: mimeType.includes('jpeg') || mimeType.includes('jpg')
				? 'jpg'
				: mimeType.includes('gif')
					? 'gif'
					: 'png';
		return {
			url: imageUrl,
			file_name: generated?.file_name || `${fallbackFileName}.${extension}`,
			mime_type: mimeType,
			size_bytes: Number(generated?.size_bytes || 0) || 0,
			bucket: generated?.bucket || 'group-social-media',
			object_path: generated?.object_path || null,
			content_hash: generated?.content_hash || null
		};
	}

	async function generateAiAssistedContent() {
		if (!slug) return;
		const userMessage = aiPromptInput.trim();
		if (!userMessage) {
			showActionError('Enter a prompt before generating content.');
			return;
		}
		const styleError = validateArtworkStyleSelection({
			styleId: aiStyleId,
			stateCode: aiSelectedStateCode,
			bikeVibeId: aiSelectedBikeVibeId
		});
		if (styleError) {
			showActionError(styleError);
			return;
		}

		clearFeedback();
		aiDraftOpen = true;
		generatingAi = true;
		aiConversation = [...aiConversation, { role: 'user', content: userMessage }];
		aiPromptInput = '';
		const hadPreviousGeneratedImages = aiGeneratedImages.length > 0;
		try {
			const storyTarget = isComposerStoryTarget();
			const selectedPlatforms = composerPlatforms.length
				? composerPlatforms
				: Array.from(new Set([...connectedPlatforms]));
			let caption = '';
			if (!storyTarget) {
				const captionPayload = await requestJson(`/api/groups/${slug}/social/ai-caption`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						source_prompt: userMessage,
						ride_details: userMessage,
						existing_caption: composerCaption,
						target_tone: `${selectedAiTone.label}: ${selectedAiTone.guidance} ${selectedAiTone.example}`,
						post_target: normalizePostTarget(composerPostTarget),
						platforms: selectedPlatforms,
						conversation_messages: aiConversation
					})
				});

				caption = captionPayload?.data?.caption || '';
				const prompt = captionPayload?.data?.ai_prompt || '';
				if (caption) {
					if (composerCaption.trim() && composerCaption.trim() !== caption.trim()) {
						const overwrite = await requestConfirmDecision({
							title: 'Replace current caption?',
							description: 'Replace your current caption with this AI suggestion?',
							details: [{ label: 'AI suggestion', value: captionPreview(caption, 140) }],
							confirmLabel: 'Replace caption',
							cancelLabel: 'Keep current',
							tone: 'warning',
							returnFocusEl: aiPromptTextareaEl
						});
						if (overwrite) composerCaption = caption;
					} else {
						composerCaption = caption;
					}
				}
				if (prompt) composerAiPrompt = prompt;
			} else {
				composerAiPrompt = userMessage;
			}

			const generated = await requestJson('/api/ai/generate-image', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					target: 'group',
					storageBucket: 'group-social-media',
					modelId: aiImageModelId,
					aspectRatio: composerAspectRatio(),
					styleId: aiStyleId,
					toneId: aiToneId,
					styleOptions: buildArtworkStyleOptions({
						styleId: aiStyleId,
						stateCode: aiSelectedStateCode,
						bikeVibeId: aiSelectedBikeVibeId
					}),
					prompt: userMessage,
					allowTextInImage: storyTarget || composerAiAddPageText,
					textOverlay: storyTarget
						? userMessage
						: composerAiAddPageText
							? caption || composerCaption || userMessage
							: '',
					context: {
						description: storyTarget ? userMessage : composerCaption || userMessage,
						ridingDisciplines: selectedPlatforms.join(', '),
						groupState: groupProfile?.state_region || '',
						groupLocation: [groupProfile?.city, groupProfile?.state_region, groupProfile?.country]
							.filter(Boolean)
							.join(', ')
					}
				})
			});

			const uploaded = normalizeGeneratedSocialImage(generated, `ai-social-4x5-${Date.now()}`);
			if (uploaded?.url) {
				/** @type {any} */
				const imageEntry = {
					...uploaded,
					aspect_ratio: composerAspectRatio(),
					platform: 'instagram,facebook'
				};
				rememberGeneratedImage(imageEntry);
			}

			if (!composerScheduledFor) {
				const next = nextSchedulableDate();
				composerScheduledFor = formatLocalDateTimeInput(next);
			}

			aiConversation = [
				...aiConversation,
				{
					role: 'assistant',
					content: buildAssistantReplyMessage(caption)
				}
			];

			actionNotice = hadPreviousGeneratedImages
				? 'Draft updated. Previous AI images stay available below while you iterate.'
				: 'Draft generated. Review and schedule, publish now, or save as draft.';
		} catch (error) {
			aiConversation = aiConversation.slice(0, -1);
			showActionError(error?.message || 'Unable to generate AI content.');
		} finally {
			generatingAi = false;
		}
	}

	/**
	 * @param {any} postId
	 * @param {any} action
	 */
	function validatePostAction(postId, action) {
		const post = posts.find((entry) => entry?.id === postId);
		const status = normalizeStatus(post?.status);
		const postPlatforms = Array.isArray(post?.platforms)
			? post.platforms
					.map((value) =>
						String(value || '')
							.trim()
							.toLowerCase()
					)
					.filter(Boolean)
			: [];

		if ((action === 'publish' || action === 'retry') && postPlatforms.length === 0) {
			showActionError('This post has no selected networks. Edit the post and choose at least one.');
			return false;
		}
		if ((action === 'publish' || action === 'retry') && postPlatforms.includes('instagram')) {
			const media = Array.isArray(post?.media) ? post.media : [];
			if (media.length === 0) {
				showActionError(
					'This post includes Instagram but has no media. Add an image before posting.'
				);
				return false;
			}
		}
		if (
			(action === 'publish' || action === 'retry') &&
			normalizePostTarget(post?.post_target) === 'story'
		) {
			const media = Array.isArray(post?.media) ? post.media : [];
			if (media.length === 0) {
				showActionError('Stories require at least one image before posting.');
				return false;
			}
		}
		if (action === 'delete' && !DELETABLE_STATUSES.has(status)) {
			showActionError('Only draft and scheduled posts can be deleted.');
			return false;
		}
		return true;
	}

	/**
	 * @param {any} post
	 * @param {'publish' | 'retry' | 'cancel' | 'delete'} action
	 */
	function requestPostActionConfirmation(post, action) {
		const postId = post?.id;
		if (!slug || !postId || postActionPending[postId]) return;
		if (!validatePostAction(postId, action)) return;

		const target = normalizePostTarget(post?.post_target);
		const postPlatforms = Array.isArray(post?.platforms)
			? post.platforms
					.map((value) =>
						String(value || '')
							.trim()
							.toLowerCase()
					)
					.filter(Boolean)
			: [];
		const captionText =
			target === 'story' && !String(post?.caption || '').trim()
				? 'Story image (no caption)'
				: captionPreview(post?.caption, 140);

		if (action === 'publish' || action === 'retry') {
			const isRetry = action === 'retry';
			openConfirmDialog({
				title: isRetry ? 'Retry publishing this post?' : 'Publish post now?',
				description: isRetry
					? 'This retries publishing immediately. Any successful post will go live.'
					: 'This post will be published live immediately. Publishing live cannot be undone.',
				details: [
					{
						label: 'Networks',
						value: postPlatforms.map((platform) => platformLabel(platform)).join(', ')
					},
					{ label: 'Post type', value: postTargetLabel(target) },
					{ label: 'Caption', value: captionText }
				],
				confirmLabel: isRetry ? 'Retry Publishing' : 'Post Now',
				busyLabel: isRetry ? 'Retrying…' : 'Publishing…',
				tone: 'primary',
				onConfirm: () => runPostAction(postId, action)
			});
			return;
		}

		if (action === 'cancel') {
			const details = [{ label: 'Post type', value: postTargetLabel(target) }];
			if (post?.scheduled_for) {
				details.push({ label: 'Scheduled for', value: formatDateTime(post.scheduled_for) });
			}
			details.push({ label: 'Caption', value: captionText });
			openConfirmDialog({
				title: 'Cancel scheduled post?',
				description:
					'This stops the scheduled publish. The post will not be permanently deleted and will remain in your list as cancelled.',
				details,
				confirmLabel: 'Cancel Scheduled Post',
				busyLabel: 'Cancelling…',
				tone: 'warning',
				onConfirm: () => runPostAction(postId, 'cancel')
			});
			return;
		}

		const status = normalizeStatus(post?.status) || 'draft';
		const statusLabel = status.charAt(0).toUpperCase() + status.slice(1);
		openConfirmDialog({
			title: 'Delete post permanently?',
			description:
				'This permanently deletes the post from Social Studio. This action cannot be undone.',
			details: [
				{ label: 'Status', value: statusLabel },
				{ label: 'Post type', value: postTargetLabel(target) },
				{ label: 'Caption', value: captionText }
			],
			confirmLabel: 'Delete Post',
			busyLabel: 'Deleting…',
			tone: 'danger',
			onConfirm: () => runPostAction(postId, 'delete')
		});
	}

	/**
	 * @param {any} postId
	 * @param {any} action
	 */
	async function runPostAction(postId, action) {
		if (!slug || !postId) return;
		/** @type {any} */
		const pathByAction = {
			publish: 'publish',
			retry: 'retry',
			cancel: 'cancel',
			delete: ''
		};
		const actionPath = pathByAction[action];
		if (actionPath === undefined) return;
		if (!validatePostAction(postId, action)) return;

		clearFeedback();
		setPending('post', postId, true);
		try {
			const isDelete = action === 'delete';
			const payload = await requestJson(
				isDelete
					? `/api/groups/${slug}/social/posts/${postId}`
					: `/api/groups/${slug}/social/posts/${postId}/${actionPath}`,
				{
					method: isDelete ? 'DELETE' : 'POST'
				}
			);
			const updatedPost = payload?.data;
			if (action === 'delete') {
				posts = posts.filter((entry) => entry.id !== postId);
			} else if (updatedPost?.id) {
				posts = posts.map((post) => (post.id === updatedPost.id ? updatedPost : post));
			} else {
				await refreshPosts();
			}

			if (action === 'retry') actionNotice = 'Retry started.';
			if (action === 'cancel') actionNotice = 'Scheduled post cancelled.';
			if (action === 'publish') actionNotice = 'Publish started.';
			if (action === 'delete') actionNotice = 'Post deleted.';
			await loadContentLibrary(contentLibraryFilter);
		} catch (error) {
			showActionError(error?.message || 'Unable to run post action.');
		} finally {
			setPending('post', postId, false);
		}
	}

	/**
	 * @param {any} [param0]
	 */
	async function syncComments({ silent = false, auto = false } = {}) {
		if (!slug) return;
		if (syncingComments) return;
		if (!silent) clearFeedback();
		const platforms = Array.from(new Set(activeConnectedPlatforms()));
		if (!platforms.length) {
			if (!silent) {
				showActionError('Connect a Facebook Page or Instagram professional account first.');
			}
			showConnectionsPanel = true;
			return;
		}

		syncingComments = true;
		try {
			/** @type {any} */
			const failures = [];
			let refreshedAny = false;

			for (const platform of platforms) {
				try {
					const syncResult = await requestJson(`/api/groups/${slug}/social/comments/sync`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ limit: 80, platform })
					});
					const summary = Array.isArray(syncResult?.data?.summary) ? syncResult.data.summary : [];
					const platformFailures = summary.filter((entry) => entry?.ok === false);
					failures.push(...platformFailures);
				} catch (error) {
					failures.push({
						platform,
						ok: false,
						error: error?.message || 'Sync failed.'
					});
				}

				await loadCommentsPage(commentsOffset);
				refreshedAny = true;
			}

			const payload = await requestJson(`/api/groups/${slug}/social`);
			hydrateSocialData(payload?.data || {});
			if (!refreshedAny) await loadCommentsPage(commentsOffset);

			if (failures.length) {
				const detail = failures
					.map((entry) => {
						const platform = platformLabel(entry?.platform || '');
						const reason = String(entry?.error || 'Sync failed.');
						return `${platform}: ${reason}`;
					})
					.join(' | ');
				if (auto) {
					console.warn('social_comments_auto_sync_failed', detail);
				} else {
					actionError = `Some comments could not be synced. ${detail}`;
					toaster.error({ title: actionError });
					actionNotice = '';
					showConnectionsPanel = true;
				}
			} else if (!silent) {
				actionNotice = 'Comments synced.';
			} else if (!auto) {
				actionNotice = 'Comments synced.';
			}
		} catch (error) {
			const message = error?.message || 'Unable to sync comments.';
			if (auto) {
				console.warn('social_comments_auto_sync_exception', message);
			} else {
				showActionError(message);
			}
		} finally {
			syncingComments = false;
		}
	}

	async function goToPreviousCommentsPage() {
		if (!hasPreviousCommentsPage || loadingComments) return;
		await loadCommentsPage(Math.max(0, commentsOffset - COMMENTS_PAGE_SIZE));
	}

	async function goToNextCommentsPage() {
		if (!hasNextCommentsPage || loadingComments) return;
		await loadCommentsPage(commentsOffset + COMMENTS_PAGE_SIZE);
	}

	/**
	 * @param {any} commentId
	 * @param {any} value
	 */
	function updateReplyDraft(commentId, value) {
		replyDrafts = { ...replyDrafts, [commentId]: value };
	}

	/**
	 * @param {any} comment
	 */
	function openInlineReply(comment) {
		activeReplyCommentId = comment.id;
	}

	/**
	 * @param {any} comment
	 * @param {Event | null} [event]
	 */
	async function generateReplyDraft(comment, event = null) {
		const commentId = comment?.id;
		if (!slug || !commentId) return;
		const triggerEl =
			event?.currentTarget instanceof HTMLElement
				? event.currentTarget
				: typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		clearFeedback();
		setPending('ai-reply', commentId, true);
		try {
			const payload = await requestJson(
				`/api/groups/${slug}/social/comments/${commentId}/ai-reply`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						target_tone: 'Friendly, helpful, concise'
					})
				}
			);
			const suggested = String(payload?.data?.reply || '').trim();
			if (!suggested) throw new Error('AI did not return a reply draft.');
			const existing = String(replyDrafts[commentId] || '').trim();
			if (existing && existing !== suggested) {
				setPending('ai-reply', commentId, false);
				const overwrite = await requestConfirmDecision({
					title: 'Replace reply draft?',
					description: 'Replace your current reply draft with the AI suggestion?',
					details: [{ label: 'AI suggestion', value: captionPreview(suggested, 140) }],
					confirmLabel: 'Replace reply',
					cancelLabel: 'Keep current',
					tone: 'warning',
					returnFocusEl: triggerEl
				});
				if (!overwrite) return;
			}
			updateReplyDraft(commentId, suggested);
			actionNotice = 'Reply draft generated.';
		} catch (error) {
			showActionError(error?.message || 'Unable to generate reply draft.');
		} finally {
			setPending('ai-reply', commentId, false);
		}
	}

	/**
	 * @param {any} commentId
	 */
	async function sendReply(commentId) {
		if (!slug || !commentId) return;
		const body = String(replyDrafts[commentId] || '').trim();
		if (!body) {
			showActionError('Reply cannot be empty.');
			return;
		}
		clearFeedback();
		setPending('reply', commentId, true);
		try {
			const payload = await requestJson(`/api/groups/${slug}/social/comments/${commentId}/reply`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ body })
			});
			const createdReply = payload?.data;
			if (createdReply?.id) {
				comments = comments.map((comment) => {
					if (comment.id !== commentId) return comment;
					const replies = Array.isArray(comment.replies) ? comment.replies : [];
					return { ...comment, replies: [createdReply, ...replies] };
				});
			}
			updateReplyDraft(commentId, '');
			activeReplyCommentId = null;
			actionNotice = 'Reply sent.';
		} catch (error) {
			showActionError(error?.message || 'Unable to send reply.');
		} finally {
			setPending('reply', commentId, false);
		}
	}
</script>

{#if canManageSocial || showClaimMessage}
	<section class="card border-surface-300-700 bg-surface-100-900 space-y-6 border p-5">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div class="min-w-0">
				<h2 class="text-xl font-semibold">Social Media Manager</h2>
			</div>
			{#if canManageSocial && socialConnectionsResolved && hasConnectedAccounts}
				<div class="flex max-w-full min-w-0 flex-wrap items-center gap-2">
					<button
						type="button"
						class="btn btn-sm preset-outlined-secondary-500"
						aria-expanded={shouldShowConnectionsPanel}
						aria-controls={shouldShowConnectionsPanel ? 'social-connections-panel' : undefined}
						onclick={() => (showConnectionsPanel = !showConnectionsPanel)}
					>
						{shouldShowConnectionsPanel ? 'Hide Connections' : 'Manage Connections'}
					</button>
					<button type="button" class="sync-btn" onclick={syncAndRefreshStudio} disabled={isBusy()}>
						<IconRefreshCw class="h-4 w-4 {loading || syncingComments ? 'animate-spin' : ''}" />
						<span>{loading || syncingComments ? 'Syncing…' : 'Sync & Refresh'}</span>
					</button>
				</div>
			{/if}
		</div>

		{#if showClaimMessage && !canManageSocial}
			<div class="card border-warning-400-600/30 bg-warning-500/10 border p-4 text-sm">
				This group must be claimed first before social media management is available.
			</div>
		{:else}
			{#if loadError}
				<div class="card border-error-400-600/35 bg-error-500/10 border p-3 text-sm" role="alert">
					{loadError}
				</div>
			{/if}
			{#if actionError}
				<div class="card border-error-400-600/35 bg-error-500/10 border p-3 text-sm" role="alert">
					{actionError}
				</div>
			{/if}
			{#if actionNotice}
				<div
					class="card border-success-400-600/35 bg-success-500/10 border p-3 text-sm"
					role="status"
					aria-live="polite"
				>
					{actionNotice}
				</div>
			{/if}

			{#if shouldShowConnectionsPanel}
				<section
					id="social-connections-panel"
					class="bg-surface-200-800 border-surface-300-700 rounded-xl border p-4 sm:p-5"
					in:fade={{ duration: 250, delay: 100 }}
				>
					<div class="relative z-10 mb-4 flex items-start gap-3">
						<div
							class="bg-secondary-500/15 flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl"
						>
							<IconSparkles class="text-secondary-400 h-5 w-5" />
						</div>
						<div>
							<h3 class="font-semibold">Connect your social accounts</h3>
							<p class="text-sm">
								Link Facebook Pages and Instagram professional accounts to publish posts directly
								from 3FP. Scheduled posts are published in 15-minute windows.
							</p>
						</div>
					</div>
					<div class="grid gap-3 md:grid-cols-2">
						{#each PLATFORMS as platform}
							{@const account = accountByPlatform(platform)}
							{@const pending = pendingByPlatform(platform)}
							<div class="card border-surface-300-700 border p-4">
								<div class="flex flex-wrap items-start justify-between gap-3">
									<div class="min-w-0 break-words">
										<div class="font-semibold">{platformLabel(platform)}</div>
										<div class="text-surface-700-300 mt-1 text-sm">
											{accountStatusSummary(platform)}
										</div>
										{#if account?.last_error}
											<div class="text-error-600-400 mt-1 text-xs">{account.last_error}</div>
										{/if}
									</div>
									<span
										class={account?.status === 'active'
											? 'chip preset-filled-success-500 text-xs'
											: 'chip preset-tonal-surface text-xs'}
									>
										{account?.status === 'active' ? 'Connected' : 'Not Connected'}
									</span>
								</div>
								<div
									class="border-surface-300-700/50 mt-4 flex flex-wrap items-center justify-between gap-4 border-t pt-3"
								>
									{#if isConnected(platform)}
										<a
											href={connectHref(platform)}
											class="btn btn-sm preset-outlined-secondary-500"
										>
											Reconnect
										</a>
										<button
											type="button"
											class="btn btn-sm preset-outlined-error-500 ml-auto"
											onclick={() => requestDisconnectConfirmation(platform)}
											disabled={Boolean(accountActionPending[platform])}
										>
											{accountActionPending[platform] ? 'Disconnecting...' : 'Disconnect'}
										</button>
									{:else}
										<a href={connectHref(platform)} class="btn btn-sm preset-filled-primary-500">
											{shouldReconnect(platform) ? 'Reconnect' : 'Connect'}
										</a>
									{/if}
								</div>

								{#if pending && Array.isArray(pending.options) && pending.options.length}
									<div
										class="card border-warning-400-600/35 bg-warning-500/10 mt-3 space-y-2 border p-3"
									>
										<div class="text-xs font-medium">
											Choose the {platformLabel(platform)} account to connect
										</div>
										{#each pending.options as option}
											{@const optionKey = `${platform}:${option.option_id}`}
											<div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
												<div class="min-w-0 text-xs break-words">
													<div class="font-semibold">{option.label || option.option_id}</div>
													{#if option.description}
														<div class="text-surface-700-300">{option.description}</div>
													{/if}
												</div>
												<button
													type="button"
													class="btn btn-sm preset-filled-primary-500"
													onclick={() =>
														selectPendingConnection(platform, pending.id, option.option_id)}
													disabled={Boolean(accountActionPending[optionKey])}
												>
													{accountActionPending[optionKey] ? 'Saving...' : 'Use This'}
												</button>
											</div>
										{/each}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				</section>
			{/if}

			{#if socialConnectionsResolved && !hasConnectedAccounts && hasSavedDisconnectedContent}
				<details class="saved-items-disclosure rounded-xl">
					<summary class="saved-items-disclosure__summary">
						<span class="saved-items-disclosure__title min-w-0 break-words">
							<span>Saved drafts &amp; library items ({savedDisconnectedCount})</span>
						</span>
						<span class="saved-items-disclosure__meta" aria-hidden="true">
							<span class="saved-items-disclosure__kicker">
								Reconnect an account to schedule or publish
							</span>
							<span class="saved-items-disclosure__chevron">
								<IconChevronRight class="h-4 w-4 shrink-0" />
							</span>
						</span>
					</summary>
					<div class="space-y-4 p-4">
						{#if posts.length > 0}
							<div class="space-y-2">
								<h4 class="text-sm font-semibold">Saved posts ({posts.length})</h4>
								<div class="grid gap-3 md:grid-cols-2">
									{#each posts as post}
										<div
											class="card border-surface-300-700 bg-surface-100-900 min-w-0 space-y-2 border p-3"
										>
											<div class="flex flex-wrap items-center justify-between gap-2">
												<span class={postTargetClass(post.post_target)}>
													{postTargetLabel(post.post_target)}
												</span>
												<span class="chip preset-tonal-surface text-xs capitalize">
													{normalizeStatus(post.status) || 'draft'}
												</span>
											</div>
											{#if postPrimaryImageUrl(post)}
												<img
													src={postPrimaryImageUrl(post)}
													alt="Saved post preview"
													class="h-32 w-full rounded-lg object-cover"
													loading="lazy"
												/>
											{/if}
											<p class="line-clamp-3 text-sm break-words">
												{captionPreview(post.caption, 150)}
											</p>
											<div class="text-surface-600-400 text-xs">
												{formatDateTime(post.scheduled_for || post.created_at)}
											</div>
										</div>
									{/each}
								</div>
							</div>
						{/if}
						{#if contentLibrary.length > 0}
							<div class="space-y-2">
								<h4 class="text-sm font-semibold">Saved library items ({contentLibrary.length})</h4>
								<div class="grid gap-3 md:grid-cols-2">
									{#each contentLibrary as item}
										<div
											class="card border-surface-300-700 bg-surface-100-900 min-w-0 space-y-2 border p-3"
										>
											<div class="flex flex-wrap items-center justify-between gap-2">
												<span class={postTargetClass(item.post_target)}>
													{postTargetLabel(item.post_target)}
												</span>
											</div>
											{#if postPrimaryImageUrl(item)}
												<img
													src={postPrimaryImageUrl(item)}
													alt="Saved library item preview"
													class="h-32 w-full rounded-lg object-cover"
													loading="lazy"
												/>
											{/if}
											<p class="line-clamp-3 text-sm break-words">
												{captionPreview(item.caption, 150)}
											</p>
											<div class="text-surface-600-400 text-xs">
												{libraryUsageLabel(item)}
											</div>
										</div>
									{/each}
								</div>
							</div>
						{/if}
					</div>
				</details>
			{/if}
		{/if}

		{#if canManageSocial && socialConnectionsResolved && hasConnectedAccounts}
			<section class="space-y-3">
				<div class="flex flex-wrap items-center justify-between gap-3">
					<div>
						<h3 class="text-base font-semibold">Content Calendar</h3>
						<p class="text-surface-700-300 mt-1 text-sm">
							View scheduled content by month, week, day, or upcoming cards.
						</p>
					</div>
					<div class="flex max-w-full min-w-0 flex-wrap items-center gap-2">
						{#if loadingPosts}
							<span class="text-surface-700-300 text-xs">Refreshing posts...</span>
						{/if}
						<button
							type="button"
							class="btn btn-sm preset-filled-secondary-500"
							onclick={() => openComposerModal()}
						>
							Schedule Content
						</button>
					</div>
				</div>

				<div
					role="group"
					aria-label="Calendar view"
					class="bg-surface-200-800/70 border-surface-500/40 inline-flex max-w-full min-w-0 flex-wrap items-center overflow-hidden rounded-lg border"
				>
					<button
						type="button"
						class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${calendarView === 'month' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
						aria-pressed={calendarView === 'month'}
						onclick={() => (calendarView = 'month')}
					>
						Month
					</button>
					<button
						type="button"
						class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${calendarView === 'week' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
						aria-pressed={calendarView === 'week'}
						onclick={() => (calendarView = 'week')}
					>
						Week
					</button>
					<button
						type="button"
						class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${calendarView === 'day' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
						aria-pressed={calendarView === 'day'}
						onclick={() => (calendarView = 'day')}
					>
						Day
					</button>
					<button
						type="button"
						class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${calendarView === 'upcoming' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
						aria-pressed={calendarView === 'upcoming'}
						onclick={() => (calendarView = 'upcoming')}
					>
						Upcoming
					</button>
				</div>

				{#if calendarView !== 'upcoming'}
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div class="min-w-0 text-sm font-semibold">
							{calendarView === 'month'
								? calendarHeaderText
								: calendarView === 'week'
									? weekHeaderText
									: new Intl.DateTimeFormat(undefined, {
											weekday: 'long',
											month: 'long',
											day: 'numeric',
											year: 'numeric'
										}).format(calendarReference)}
						</div>
						<div class="flex max-w-full min-w-0 flex-wrap gap-2">
							<button
								type="button"
								class="social-date-nav-btn bg-surface-200-800/80 hover:bg-surface-300-700 text-surface-900-100 rounded-lg px-3 py-1.5 text-sm"
								onclick={() => shiftCalendar(-1)}
							>
								Prev
							</button>
							<button
								type="button"
								class="social-date-nav-btn bg-surface-200-800/80 hover:bg-surface-300-700 text-surface-900-100 rounded-lg px-3 py-1.5 text-sm"
								onclick={resetCalendarToToday}
							>
								Today
							</button>
							<button
								type="button"
								class="social-date-nav-btn bg-surface-200-800/80 hover:bg-surface-300-700 text-surface-900-100 rounded-lg px-3 py-1.5 text-sm"
								onclick={() => shiftCalendar(1)}
							>
								Next
							</button>
						</div>
					</div>
				{/if}

				{#snippet calendarSlotAddButton(
					date,
					hour = 9,
					buttonClass = '',
					compact = false,
					includeTime = false
				)}
					<button
						type="button"
						class={`social-slot-add-btn text-secondary-700-300 font-semibold ${buttonClass}`}
						onclick={() => handleCalendarSlotClick(date, hour)}
					>
						{#if compact}
							<span aria-hidden="true">+</span><span class="sr-only"
								>Schedule a post on {date.toLocaleDateString()}</span
							>
						{:else}
							Add<span class="sr-only"
								>, schedule a post{includeTime ? ` at ${formatHourLabel(hour)}` : ''} on {date.toLocaleDateString()}</span
							>
						{/if}
					</button>
				{/snippet}

				{#snippet calendarPostButton(post, captionLimit, buttonClass = '', showTime = false)}
					<button
						type="button"
						class={`social-calendar-post-btn w-full rounded text-left ${buttonClass} ${calendarPostClass(post)}`}
						onclick={(event) => {
							event.stopPropagation();
							handleCalendarPostClick(post);
						}}
					>
						{showTime
							? `${new Intl.DateTimeFormat(undefined, {
									hour: 'numeric',
									minute: '2-digit'
								}).format(post._scheduledAt)} - `
							: ''}[{postTargetLabel(post?.post_target)}] {captionPreview(
							post.caption,
							captionLimit
						)}
					</button>
				{/snippet}

				{#key calendarView}
					<div transition:fade={{ duration: 180 }}>
						{#if calendarView === 'month'}
							<div class="grid gap-2 sm:hidden">
								{#each mobileMonthDays as day}
									<div
										class={`event-card bg-surface-50-950 border-surface-500/20 border p-3 text-left ${day.inMonth ? 'text-surface-900-100' : 'text-surface-500'}`}
									>
										<div class="flex flex-wrap items-center justify-between gap-2">
											<div class="text-xs font-semibold">
												{formatCalendarDayHeading(day.date)}
											</div>
											<div class="flex items-center gap-2">
												<div class="text-[11px]">{day.items.length} posts</div>
												{@render calendarSlotAddButton(
													day.date,
													9,
													'hover:bg-secondary-500/10 inline-flex min-h-[44px] items-center rounded px-2.5 py-1 text-xs'
												)}
											</div>
										</div>
										{#if day.items.length > 0}
											<div class="mt-2 space-y-1">
												{#each day.items.slice(0, 2) as post}
													{@render calendarPostButton(
														post,
														30,
														'inline-flex min-h-[44px] items-center px-2 py-1.5 text-[11px] font-medium',
														true
													)}
												{/each}
											</div>
										{/if}
									</div>
								{/each}
							</div>
							<div class="hidden sm:block">
								<div
									class="text-surface-700-300 grid grid-cols-7 gap-0 text-center text-[11px] font-semibold tracking-wide uppercase"
								>
									<div>Sun</div>
									<div>Mon</div>
									<div>Tue</div>
									<div>Wed</div>
									<div>Thu</div>
									<div>Fri</div>
									<div>Sat</div>
								</div>
								<div class="grid grid-cols-7 gap-0">
									{#each monthMatrix as week, i}
										{#each week as day, j}
											<div
												class={`event-card bg-surface-50-950 border-surface-500/20 flex h-28 flex-col border p-2 text-left transition-colors ${day.inMonth ? 'text-surface-900-100' : 'text-surface-500'}`}
												style="--stagger: {(i * 7 + j) % 21}"
											>
												<div class="flex items-center justify-between gap-1">
													<span class="text-[11px] font-semibold">{day.date.getDate()}</span>
													{@render calendarSlotAddButton(
														day.date,
														9,
														'hover:bg-secondary-500/10 rounded px-1 text-[10px]',
														true
													)}
												</div>
												<div class="mt-1 min-h-0 flex-1 space-y-1 overflow-y-auto">
													{#if day.items.length > 0}
														{#each day.items.slice(0, 3) as post}
															{@render calendarPostButton(
																post,
																36,
																'block px-1 py-0.5 text-[11px] font-medium',
																true
															)}
														{/each}
														{#if day.items.length > 3}
															<div class="text-secondary-700-300 text-[10px] font-medium">
																+{day.items.length - 3} more
															</div>
														{/if}
													{/if}
												</div>
											</div>
										{/each}
									{/each}
								</div>
							</div>
						{:else if calendarView === 'week'}
							<div class="grid gap-2 lg:hidden">
								{#each weekDays as day (day.key)}
									<div
										class="event-card bg-surface-50-950 border-surface-500/20 text-surface-900-100 border p-3 text-left"
									>
										<div class="flex flex-wrap items-center justify-between gap-2">
											<div class="text-xs font-semibold">
												{formatCalendarDayHeading(day.date)}
											</div>
											<div class="flex items-center gap-2">
												<div class="text-[11px]">{day.posts.length} posts</div>
												{@render calendarSlotAddButton(
													day.date,
													9,
													'hover:bg-secondary-500/10 inline-flex min-h-[44px] items-center rounded px-2.5 py-1 text-xs'
												)}
											</div>
										</div>
										{#if day.posts.length > 0}
											<div class="mt-2 space-y-1">
												{#each day.posts as post}
													{@render calendarPostButton(
														post,
														40,
														'inline-flex min-h-[44px] items-center px-2 py-1.5 text-[11px] font-medium',
														true
													)}
												{/each}
											</div>
										{/if}
									</div>
								{/each}
							</div>
							<div class="hidden overflow-x-auto lg:block">
								<ResponsiveTableScroll label="Weekly social post schedule">
									<table class="table min-w-[1100px]" aria-label="Weekly social post schedule">
										<thead>
											<tr>
												<th scope="col" class="w-24">Time</th>
												{#each weekDays as day}
													<th scope="col">
														{formatCalendarDayHeading(day.date)}
													</th>
												{/each}
											</tr>
										</thead>
										<tbody>
											{#each weekRows as row}
												<tr>
													<th scope="row" class="text-left text-xs font-semibold whitespace-nowrap">
														{formatHourLabel(row.hour)}
													</th>
													{#each row.slots as slot}
														<td class="p-1 align-top">
															<div
																class="border-surface-400-600/40 min-h-16 w-full rounded-lg border p-2 text-left"
															>
																<div class="mb-1 flex justify-end">
																	{@render calendarSlotAddButton(
																		slot.day.date,
																		row.hour,
																		'text-[10px]',
																		false,
																		true
																	)}
																</div>
																{#if slot.posts.length > 0}
																	{#each slot.posts as post}
																		{@render calendarPostButton(
																			post,
																			38,
																			'mb-1 block px-2 py-1 text-[10px]'
																		)}
																	{/each}
																{/if}
															</div>
														</td>
													{/each}
												</tr>
											{/each}
										</tbody>
									</table>
								</ResponsiveTableScroll>
							</div>
						{:else if calendarView === 'day'}
							<div class="card border-surface-300-700 border p-3">
								<div class="space-y-2">
									{#each daySlots as slot}
										<div
											class="border-surface-400-600/40 flex w-full items-start justify-between gap-3 rounded-lg border p-3 text-left"
										>
											<div
												class="flex w-20 shrink-0 flex-col items-start gap-2 text-sm font-semibold"
											>
												{new Intl.DateTimeFormat(undefined, {
													hour: 'numeric',
													minute: '2-digit'
												}).format(slot.date)}
												{@render calendarSlotAddButton(
													calendarReference,
													slot.hour,
													'hover:bg-secondary-500/10 inline-flex min-h-[44px] items-center rounded px-2 py-1 text-xs',
													false,
													true
												)}
											</div>
											<div class="min-w-0 flex-1">
												{#if slot.posts.length > 0}
													{#each slot.posts as post}
														{@render calendarPostButton(
															post,
															72,
															'mb-1 inline-flex min-h-[44px] items-center px-2 py-1 text-xs'
														)}
													{/each}
												{/if}
											</div>
										</div>
									{/each}
								</div>
							</div>
						{:else}
							<div class="space-y-3">
								{#if upcomingCards.length === 0}
									<div
										class="card preset-filled-surface-100-900 border-surface-200-800 flex flex-col items-center justify-center border p-8 text-center"
									>
										<div
											class="bg-surface-200-800 mb-3 flex h-12 w-12 items-center justify-center rounded-full"
										>
											<IconCalendar class="text-surface-600-400 h-6 w-6" />
										</div>
										<p class="text-surface-700-300 text-sm font-medium">No upcoming content</p>
										<p class="text-surface-600-400 mt-1 text-xs">Schedule posts to see them here</p>
									</div>
								{:else}
									{#each upcomingCards as post}
										<div
											class="card preset-filled-surface-100-900 border-surface-200-800 group hover:border-primary-500/30 relative overflow-hidden border transition-all duration-200"
										>
											<!-- Status indicator line -->
											<div
												class="absolute top-0 bottom-0 left-0 w-1 {getStatusColor(post.status)}"
											></div>

											<div class="flex flex-col gap-3 p-4 sm:flex-row sm:gap-4">
												<!-- Media thumbnail -->
												<button
													type="button"
													aria-label={`Open ${postTargetLabel(post?.post_target)} post: ${captionPreview(post.caption, 80)}`}
													class="social-upcoming-thumb-btn bg-surface-200-800 border-surface-300-700 relative block h-36 w-full flex-shrink-0 cursor-pointer overflow-hidden rounded-lg border p-0 text-left transition-transform duration-200 sm:h-24 sm:w-24 sm:hover:scale-105"
													onclick={() => openUpcomingCard(post)}
												>
													{#if postPrimaryImageUrl(post)}
														<img
															src={postPrimaryImageUrl(post)}
															alt=""
															class="h-full w-full object-cover"
															loading="lazy"
														/>
													{:else}
														<span class="flex h-full w-full items-center justify-center">
															<IconImage class="text-surface-500 h-8 w-8" aria-hidden="true" />
														</span>
													{/if}

													<!-- Target badge overlay -->
													<span class="absolute right-1 bottom-1">
														<span
															class="bg-surface-900/80 text-surface-100 rounded px-1.5 py-0.5 text-[10px] font-semibold tracking-wide uppercase"
														>
															{postTargetLabel(post?.post_target)}
														</span>
													</span>
												</button>

												<!-- Content -->
												<div class="flex min-w-0 flex-1 flex-col justify-between">
													<div class="min-w-0">
														<button
															type="button"
															class="social-upcoming-caption-btn hover:text-primary-400 block w-full cursor-pointer border-0 bg-transparent p-0 text-left text-sm leading-snug font-medium transition-colors"
															onclick={() => openUpcomingCard(post)}
														>
															<span class="line-clamp-2">{captionPreview(post.caption, 100)}</span>
														</button>

														<!-- Meta row: platforms + time -->
														<div class="mt-2 flex flex-wrap items-center gap-2">
															<!-- Platform icons -->
															<div class="flex items-center gap-1">
																{#if Array.isArray(post?.platforms) && post.platforms.length > 0}
																	{#each post.platforms as platform}
																		<div
																			class="bg-surface-200-800 flex h-5 w-5 items-center justify-center rounded"
																		>
																			{#if platform === 'instagram'}
																				<BrandInstagram class="h-3 w-3 text-pink-500" />
																			{:else}
																				<BrandFacebook class="h-3 w-3 text-blue-500" />
																			{/if}
																			<span class="sr-only">{platformLabel(platform)}</span>
																		</div>
																	{/each}
																{:else}
																	<span class="text-surface-600-400 text-xs">No platforms</span>
																{/if}
															</div>

															<!-- Time -->
															<div class="text-surface-600-400 flex items-center gap-1 text-xs">
																<IconClock class="h-3 w-3" />
																<span>{formatTimeAgo(post)}</span>
															</div>
														</div>
													</div>

													<!-- Action buttons -->
													<div class="mt-3 flex min-w-0 flex-wrap items-center gap-1.5">
														{#if post.status === 'failed'}
															<button
																type="button"
																class="btn-icon btn-icon-sm preset-outlined-warning-500"
																onclick={(event) => {
																	event.stopPropagation();
																	requestPostActionConfirmation(post, 'retry');
																}}
																disabled={Boolean(postActionPending[post.id])}
																aria-label="Retry"
																title="Retry"
															>
																<IconRefreshCw class="h-4 w-4" />
															</button>
														{/if}

														{#if PUBLISHABLE_STATUSES.has(normalizeStatus(post.status))}
															<button
																type="button"
																class="btn btn-sm preset-filled-primary-500 shrink-0 whitespace-nowrap"
																onclick={(event) => {
																	event.stopPropagation();
																	requestPostActionConfirmation(post, 'publish');
																}}
																disabled={Boolean(postActionPending[post.id])}
															>
																Post Now
															</button>
														{/if}

														{#if !isReadOnlyPost(post)}
															<button
																type="button"
																class="btn-icon btn-icon-sm preset-outlined-secondary-500"
																onclick={(event) => {
																	event.stopPropagation();
																	openComposerModal(resolvePostDate(post), { post });
																}}
																aria-label="Edit/Reschedule"
																title="Edit/Reschedule"
															>
																<IconEdit3 class="h-4 w-4" />
															</button>
														{/if}

														{#if CANCELLABLE_STATUSES.has(normalizeStatus(post.status))}
															<button
																type="button"
																class="btn-icon btn-icon-sm preset-outlined-warning-500"
																onclick={(event) => {
																	event.stopPropagation();
																	requestPostActionConfirmation(post, 'cancel');
																}}
																disabled={Boolean(postActionPending[post.id])}
																aria-label="Cancel"
																title="Cancel"
															>
																<IconX class="h-4 w-4" />
															</button>
														{/if}

														{#if DELETABLE_STATUSES.has(normalizeStatus(post.status))}
															<button
																type="button"
																class="btn-icon btn-icon-sm preset-outlined-error-500"
																onclick={(event) => {
																	event.stopPropagation();
																	requestPostActionConfirmation(post, 'delete');
																}}
																disabled={Boolean(postActionPending[post.id])}
																aria-label="Delete"
																title="Delete"
															>
																<IconTrash2 class="h-4 w-4" />
															</button>
														{/if}
													</div>
												</div>
											</div>

											<!-- Error banner -->
											{#if post.last_publish_error}
												<div
													class="border-error-500/20 bg-error-500/10 flex items-start gap-2 border-t px-4 py-2"
												>
													<IconAlertCircle class="text-error-500 mt-0.5 h-4 w-4 flex-shrink-0" />
													<p class="text-error-700-300 text-xs">{post.last_publish_error}</p>
												</div>
											{/if}
										</div>
									{/each}
								{/if}
							</div>
						{/if}
					</div>
				{/key}
			</section>

			{#if composerModalOpen}
				<dialog
					bind:this={composerDialog}
					class="composer-dialog"
					aria-labelledby="social-composer-title"
					oncancel={handleComposerDialogCancel}
					onclose={() => closeComposerModal({ force: true })}
					onclick={(event) => {
						if (isDialogBackdropClick(event)) closeComposerModal();
					}}
				>
					<div class="composer-panel dark">
						<!-- Header -->
						<div class="composer-header">
							<div class="flex min-w-0 items-center gap-3">
								<div class="composer-header-icon">
									<IconSparkles class="h-4 w-4" />
								</div>
								<div class="min-w-0">
									<h3 id="social-composer-title" class="composer-title">
										{composerReadOnly
											? composerSourceStatus === 'publishing'
												? 'Publishing Post Details'
												: 'Published Post Details'
											: editingPostId
												? 'Edit Post'
												: 'Schedule Content'}
									</h3>
									<p class="composer-subtitle">
										{composerReadOnly
											? composerSourceStatus === 'publishing'
												? 'This post is currently publishing and shown in read-only mode.'
												: 'Published content is shown in read-only mode.'
											: editingPostId
												? 'Update this draft or scheduled post in place'
												: 'Draft, schedule, or publish to social media'}
									</p>
								</div>
							</div>
							<div class="flex shrink-0 items-center gap-2">
								{#if generatingAi}
									<span class="composer-generating-badge">
										<IconLoader class="h-3 w-3 animate-spin" />
										Generating…
									</span>
								{/if}
								<button
									type="button"
									class="composer-close-btn"
									onclick={closeComposerModal}
									aria-label="Close dialog"
								>
									<IconX class="h-4 w-4" />
								</button>
							</div>
						</div>

						<!-- Inline feedback -->
						{#if actionError}
							<div class="composer-feedback composer-feedback--error" role="alert">
								{actionError}
							</div>
						{:else if actionNotice}
							<div
								class="composer-feedback composer-feedback--success"
								role="status"
								aria-live="polite"
							>
								{actionNotice}
							</div>
						{/if}
						{#if composerPreviewHasImage && !mobilePreviewOpenEffective}
							<div class="composer-mobile-preview-row">
								<button
									type="button"
									class="composer-mobile-preview-toggle"
									aria-expanded={mobilePreviewOpenEffective}
									aria-controls="social-composer-preview-panel"
									onclick={toggleMobilePreview}
								>
									<IconMaximize2 class="h-3.5 w-3.5" />
									Show preview
								</button>
							</div>
						{/if}

						<!-- Body: two-panel on large screens -->
						<div
							class="composer-body"
							class:composer-body--preview-expanded={composerPreviewExpandedEffective}
						>
							<!-- LEFT: Form -->
							<div
								class="composer-form"
								class:composer-form--hidden={composerPreviewExpandedEffective}
								class:composer-form--mobile-hidden={mobilePreviewOpenEffective}
							>
								<div class="field-group">
									<div id="composer-post-type-label" class="field-label">Post Type</div>
									<div
										role="group"
										aria-labelledby="composer-post-type-label"
										class="bg-surface-200-800/70 border-surface-500/40 grid w-full grid-cols-2 items-center overflow-hidden border"
									>
										{#each POST_TARGETS as target}
											{@const active = normalizePostTarget(composerPostTarget) === target}
											<button
												type="button"
												class={`social-segmented-btn w-full px-3 py-1.5 text-sm transition-colors ${active ? 'bg-primary-500 text-surface-950 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
												aria-pressed={active}
												onclick={() => (composerPostTarget = target)}
												disabled={composerReadOnly}
											>
												{postTargetLabel(target)}
											</button>
										{/each}
									</div>
								</div>

								<!-- Platforms -->
								<div class="field-group">
									<div id="composer-platforms-label" class="field-label">Publish To</div>
									<div
										class="platform-toggles"
										role="group"
										aria-labelledby="composer-platforms-label"
									>
										{#each PLATFORMS as platform}
											{@const active = composerPlatforms.includes(platform)}
											{@const connected = isConnected(platform)}
											<button
												type="button"
												class="platform-chip"
												class:platform-chip--active={active}
												class:platform-chip--disabled={!connected}
												aria-pressed={active}
												onclick={() => toggleComposerPlatform(platform)}
												disabled={!connected || composerReadOnly}
												title={connected
													? platformLabel(platform)
													: `${platformLabel(platform)} — not connected`}
											>
												{#if platform === 'facebook'}
													<span class="platform-chip__icon platform-chip__icon--fb">f</span>
												{:else}
													<span class="platform-chip__icon platform-chip__icon--ig">◎</span>
												{/if}
												<span>{platformLabel(platform)}</span>
												{#if active}
													<IconCheck class="platform-chip__check h-3.5 w-3.5" />
												{/if}
											</button>
										{/each}
									</div>
								</div>

								{#if !isComposerStoryTarget()}
									<!-- Caption -->
									<div class="field-group">
										<label for="composer-caption" class="field-label">Caption</label>
										<textarea
											id="composer-caption"
											class="composer-textarea composer-textarea--tall"
											bind:value={composerCaption}
											placeholder="Share ride details, schedule, and call to action..."
											rows="5"
											disabled={composerReadOnly}></textarea>
									</div>
								{/if}

								<!-- Media Uploads -->
								<div class="field-group">
									<div class="field-label">Media</div>
									<FileUploadTrigger
										variant="dropzone"
										inputId="composer-media-input"
										dataFocusKey="composer-media-upload"
										multiple
										accept="image/jpeg,image/png,image/webp,image/gif"
										disabled={composerReadOnly}
										resetOnSelect={true}
										class="media-drop-zone"
										dragActiveClass="media-drop-zone--active"
										onSelectFiles={(files) =>
											uploadSelectedMediaFiles(files, { silentIfEmpty: true })}
									>
										<IconUpload class="h-5 w-5 opacity-50" aria-hidden="true" />
										<span class="text-sm font-medium">Drop images here or <u>browse</u></span>
										<span class="text-xs opacity-60">PNG, JPG, WebP</span>
									</FileUploadTrigger>
									{#if uploadingMedia}
										<div class="media-queued-row">
											<span class="inline-flex items-center gap-2 text-xs opacity-70">
												<IconLoader class="h-3.5 w-3.5 animate-spin" />
												Uploading
												{#if queuedMediaFiles.length > 0}
													: {queuedMediaFiles.map((f) => f.name).join(', ')}
												{/if}
											</span>
										</div>
									{/if}
									{#if composerMedia.length}
										<div class="media-thumbs">
											{#each composerMedia as item, index}
												<div class="media-thumb">
													{#if item.url}
														<img
															src={item.url}
															alt={item.file_name || 'media'}
															class="media-thumb__img"
														/>
													{:else}
														<IconImage class="h-6 w-6 opacity-40" />
													{/if}
													<button
														type="button"
														class="media-thumb__remove"
														onclick={() => removeMediaItem(index)}
														aria-label="Remove"
														disabled={composerReadOnly}
													>
														<IconX class="h-3 w-3" />
													</button>
												</div>
											{/each}
										</div>
									{/if}
									{#if composerPlatforms.includes('instagram') && composerMedia.length === 0}
										<div class="composer-tip composer-tip--warn">
											Instagram requires at least one uploaded image.
										</div>
									{/if}
								</div>

								<!-- Schedule Time -->
								<div class="field-group">
									<label for="composer-schedule-time" class="field-label">
										<IconClock
											class="mr-0.5 inline-block h-3.5 w-3.5 align-text-bottom"
											aria-hidden="true"
										/>
										Schedule Time
									</label>
									<div class="schedule-row">
										<div class="schedule-row__input-wrap">
											<IconCalendar class="schedule-row__icon h-4 w-4" aria-hidden="true" />
											<input
												id="composer-schedule-time"
												class="composer-input schedule-row__input"
												type="datetime-local"
												step="900"
												min={minimumSchedulableInputValue}
												bind:value={composerScheduledFor}
												onchange={snapScheduledInput}
												disabled={composerReadOnly}
											/>
										</div>
										<div class="schedule-row__meta">
											{#if effectiveScheduleBucket}
												<span class="schedule-slot-badge">
													<IconCheck class="h-3 w-3" />
													Publishes {new Intl.DateTimeFormat(undefined, {
														month: 'short',
														day: 'numeric',
														hour: 'numeric',
														minute: '2-digit'
													}).format(effectiveScheduleBucket)}
												</span>
											{:else}
												<span class="schedule-slot-hint">Posts in 15-min windows</span>
											{/if}
										</div>
									</div>
								</div>

								<!-- Collapsed AI Draft Disclosure -->
								<details class="ai-draft-disclosure" bind:open={aiDraftOpen}>
									<summary class="ai-draft-disclosure__summary">
										<span class="ai-draft-disclosure__title">
											<IconSparkles class="h-4 w-4 shrink-0" aria-hidden="true" />
											<span>Draft with AI</span>
										</span>
										<span class="ai-draft-disclosure__meta" aria-hidden="true">
											<span class="ai-draft-disclosure__kicker">
												Caption &amp; {composerAspectRatio()} artwork
											</span>
											<span class="ai-draft-disclosure__chevron">
												<IconChevronRight class="h-4 w-4 shrink-0" />
											</span>
										</span>
									</summary>
									<section class="ai-draft-panel" class:ai-draft-panel--active={generatingAi}>
										<div class="ai-draft-panel__body">
											<div class="ai-draft-panel__thread">
												{#if aiConversation.length === 0}
													<div class="ai-draft-panel__welcome">
														<div class="ai-draft-panel__bubble">
															<div class="ai-draft-panel__bubble-header">
																<div class="ai-draft-panel__bubble-avatar">
																	<IconSparkles class="h-3.5 w-3.5" />
																</div>
																<div class="ai-draft-panel__bubble-meta">
																	<span class="ai-draft-panel__bubble-label">AI Assistant</span>
																	<span class="ai-draft-panel__bubble-kicker">
																		{composerAspectRatio()} image
																	</span>
																</div>
															</div>
															<p class="ai-draft-panel__bubble-text">
																{#if isComposerStoryTarget()}
																	Describe the story in plain language. Include the angle, emotional
																	energy, and what text should live in the image.
																{:else}
																	Describe the post in plain language. Include the angle, emotional
																	energy, and what you want people to do next.
																{/if}
															</p>
														</div>
													</div>
												{:else}
													<div class="ai-draft-panel__messages">
														{#each aiConversation as message}
															<div
																class="ai-draft-panel__message"
																class:ai-draft-panel__message--user={message.role === 'user'}
																class:ai-draft-panel__message--assistant={message.role ===
																	'assistant'}
															>
																<div class="ai-draft-panel__message-avatar">
																	{#if message.role === 'assistant'}
																		<IconSparkles class="h-4 w-4" />
																	{:else}
																		<span class="ai-draft-panel__message-avatar-text">You</span>
																	{/if}
																</div>
																<div class="ai-draft-panel__message-content">
																	<p class="ai-draft-panel__message-text">{message.content}</p>
																</div>
															</div>
														{/each}
														{#if generatingAi}
															<div
																class="ai-draft-panel__message ai-draft-panel__message--assistant"
															>
																<div class="ai-draft-panel__message-avatar">
																	<IconSparkles class="h-4 w-4" />
																</div>
																<div class="ai-draft-panel__message-content">
																	<div class="ai-draft-panel__typing">
																		<span></span>
																		<span></span>
																		<span></span>
																	</div>
																</div>
															</div>
														{/if}
													</div>
												{/if}
											</div>
											{#if aiConversation.length > 0 && !composerReadOnly}
												<div class="ai-draft-panel__thread-actions">
													<button
														type="button"
														class="ai-draft-panel__clear-btn"
														onclick={resetAiConversation}
														title="Clear conversation"
													>
														<IconRefreshCw class="h-4 w-4" />
														<span>Clear</span>
													</button>
												</div>
											{/if}
											<div class="ai-draft-panel__composer">
												<textarea
													bind:this={aiPromptTextareaEl}
													class="composer-textarea ai-draft-panel__textarea"
													bind:value={aiPromptInput}
													onkeydown={handleAiPromptKeydown}
													aria-label={isComposerStoryTarget()
														? 'AI story prompt'
														: 'AI post prompt'}
													placeholder={aiConversation.length
														? isComposerStoryTarget()
															? 'Reply with changes to story wording or image direction...'
															: 'Reply with changes to the caption or image...'
														: isComposerStoryTarget()
															? 'Example: Make a story slide that says "3 feet is the law" with a bold rider-rights call to action.'
															: 'Example: Write a rebellious caption about why the 3-foot passing law is legal and enforceable, and end with a rider-rights call to action.'}
													rows="3"
													disabled={composerReadOnly}></textarea>
												<button
													type="button"
													class="ai-draft-panel__send-btn"
													onclick={generateAiAssistedContent}
													disabled={generatingAi || composerReadOnly || !aiPromptInput.trim()}
													aria-label="Send message"
												>
													{#if generatingAi}
														<IconLoader class="h-4 w-4 animate-spin" />
													{:else}
														<IconSend class="h-4 w-4" />
													{/if}
												</button>
											</div>
											{#if aiConversation.length > 0}
												<p class="ai-draft-panel__composer-hint">
													Press Enter to send, Shift+Enter for new line
												</p>
											{/if}
											<!-- AI Settings Row -->
											<div class="ai-settings-panel">
												<div class="ai-settings-row">
													<!-- Voice / Tone (Social Copywriting) -->
													<div class="ai-setting">
														<label class="ai-setting__label" for="ai-tone"
															>Voice · caption & image</label
														>
														<select
															id="ai-tone"
															class="ai-setting__select"
															bind:value={aiToneId}
															disabled={composerReadOnly}
														>
															{#each AI_TONE_OPTIONS as tone (tone.id)}
																<option value={tone.id}>{tone.label}</option>
															{/each}
														</select>
													</div>

													<!-- Shared Style, State, and Bike Theme Controls -->
													<ArtworkStyleFields
														compact
														bind:styleId={aiStyleId}
														bind:stateCode={aiSelectedStateCode}
														bind:bikeVibeId={aiSelectedBikeVibeId}
														disabled={composerReadOnly}
														showStyleDescription={false}
														idPrefix="social-ai-style"
														buildContext={buildSocialArtworkContext}
													/>

													<!-- Model Toggle -->
													<div class="ai-setting ai-setting--model">
														<span id="composer-ai-model-label" class="ai-setting__label">Model</span
														>
														<div
															class="ai-model-toggle"
															role="group"
															aria-labelledby="composer-ai-model-label"
														>
															{#each SOCIAL_IMAGE_GENERATION_MODELS as option (option.id)}
																{@const active = aiImageModelId === option.id}
																<button
																	type="button"
																	class="ai-model-toggle__btn"
																	class:ai-model-toggle__btn--active={active}
																	aria-pressed={active}
																	onclick={() => (aiImageModelId = option.id)}
																	disabled={composerReadOnly}
																>
																	{option.label}
																</button>
															{/each}
														</div>
													</div>
													{#if !isComposerStoryTarget()}
														<div class="ai-setting ai-setting--switch">
															<label class="ai-setting__label" for="composer-ai-add-page-text">
																Image Text
															</label>
															<label class="ai-switch">
																<input
																	id="composer-ai-add-page-text"
																	type="checkbox"
																	bind:checked={composerAiAddPageText}
																	disabled={composerReadOnly}
																/>
																<span class="ai-switch__track" aria-hidden="true">
																	<span class="ai-switch__thumb"></span>
																</span>
															</label>
														</div>
													{/if}
												</div>
											</div>

											{#if selectedAiStyle?.description}
												<p class="ai-tone-hint">{selectedAiStyle.description}</p>
											{/if}
											<!-- Voice guidance hint (social copywriting only) -->
											{#if selectedAiTone?.guidance}
												<p class="ai-tone-hint">{selectedAiTone.guidance}</p>
											{/if}
										</div>

										{#if aiGeneratedImages.length > 0}
											<div class="ai-generated-history">
												<div class="ai-generated-history__header">
													<span class="field-label-sm">Recent AI Images</span>
													<span class="ai-generated-history__hint">
														Selecting one makes it the active post image.
													</span>
												</div>
												<div class="ai-generated-history__grid">
													{#each aiGeneratedImages as item}
														{@const selected = item?.url === aiSelectedImageUrl}
														<div
															class="ai-generated-history__card"
															class:ai-generated-history__card--selected={selected}
														>
															<button
																type="button"
																class="ai-generated-history__preview"
																onclick={() => selectGeneratedImage(item)}
																disabled={composerReadOnly}
															>
																<img
																	src={item.url}
																	alt={item.file_name || 'Generated image'}
																	class="ai-generated-history__image"
																/>
															</button>
															<div class="ai-generated-history__actions">
																<button
																	type="button"
																	class="ai-generated-history__btn"
																	onclick={() => selectGeneratedImage(item)}
																	disabled={composerReadOnly || selected}
																>
																	{selected ? 'Active' : 'Use'}
																</button>
																<button
																	type="button"
																	class="ai-generated-history__icon-btn"
																	onclick={() => removeGeneratedImage(item.url)}
																	disabled={composerReadOnly}
																	aria-label="Remove image"
																	title="Remove image"
																>
																	<IconTrash2 class="h-4 w-4" />
																</button>
															</div>
														</div>
													{/each}
												</div>
											</div>
										{/if}
									</section>
								</details>
							</div>
							<!-- /composer-form -->

							<!-- RIGHT: Live preview pane -->
							<LandmarkAside
								ariaLabelledby="social-composer-preview-heading"
								class={`${mobilePreviewOpenEffective ? 'flex w-full flex-1' : 'hidden lg:flex'} ${composerPreviewExpandedEffective ? 'w-full' : 'lg:w-64 lg:shrink-0'} min-h-0`}
							>
								<div
									id="social-composer-preview-panel"
									class="composer-preview"
									class:composer-preview--expanded={composerPreviewExpandedEffective}
									class:composer-preview--mobile-open={mobilePreviewOpenEffective}
								>
									<div class="composer-preview__header">
										<div class="flex items-center gap-2">
											<h3 id="social-composer-preview-heading" class="preview-label">Preview</h3>
											<span class={postTargetClass(composerPostTarget)}>
												{postTargetLabel(composerPostTarget)}
											</span>
										</div>
										{#if getDraftPreviewImage()?.url}
											<button
												type="button"
												class="composer-preview-toggle composer-preview-toggle--desktop"
												aria-expanded={composerPreviewExpandedEffective}
												aria-controls="social-composer-preview-panel"
												onclick={toggleComposerPreviewExpanded}
											>
												<IconMaximize2 class="h-3.5 w-3.5" />
												View large
											</button>
											{#if mobilePreviewOpenEffective}
												<button
													type="button"
													class="composer-preview-toggle composer-preview-toggle--mobile lg:hidden"
													onclick={closeMobilePreview}
												>
													<IconMinimize2 class="h-3.5 w-3.5" />
													Back to editor
												</button>
											{/if}
										{/if}
									</div>
									<div class="composer-preview__image-wrap">
										{#if getDraftPreviewImage()?.url}
											<img
												src={getDraftPreviewImage().url}
												alt="Draft preview"
												class="composer-preview__image"
												class:composer-preview__image--expanded={composerPreviewExpanded}
											/>
										{:else}
											<div class="composer-preview__placeholder">
												<IconImage class="h-10 w-10" />
												<span class="mt-2 text-center text-xs"
													>Upload or generate an image to preview</span
												>
											</div>
										{/if}
									</div>
									{#if !isComposerStoryTarget()}
										<div class="composer-preview__caption">
											{#if composerCaption.trim()}
												<p class="composer-preview__caption-text">{composerCaption.trim()}</p>
											{:else}
												<p class="text-sm italic opacity-30">Your caption will appear here…</p>
											{/if}
										</div>
									{/if}
									{#if effectiveScheduleBucket}
										<div class="composer-preview__time">
											<IconClock class="h-3 w-3 flex-shrink-0" />
											{new Intl.DateTimeFormat(undefined, {
												weekday: 'short',
												month: 'short',
												day: 'numeric',
												hour: 'numeric',
												minute: '2-digit'
											}).format(effectiveScheduleBucket)}
										</div>
									{/if}
								</div>
							</LandmarkAside>
						</div>
						<!-- /composer-body -->

						<!-- Sticky Footer -->
						<div class="composer-footer">
							{#if composerReadOnly}
								<div class="w-full text-right">
									<button
										type="button"
										class="composer-btn composer-btn--ghost"
										onclick={closeComposerModal}
									>
										Close
									</button>
								</div>
							{:else}
								<div class="flex flex-wrap gap-2">
									<button
										type="button"
										class="btn preset-filled-primary-500"
										onclick={() => submitComposer('schedule')}
										disabled={Boolean(submittingIntent)}
									>
										{#if submittingIntent === 'schedule'}
											<IconLoader class="h-4 w-4 animate-spin" />
											Scheduling…
										{:else}
											<IconCalendar class="h-4 w-4" />
											Schedule
										{/if}
									</button>
									<button
										type="button"
										class="btn preset-filled-secondary-500"
										onclick={requestComposerPublishConfirmation}
										disabled={Boolean(submittingIntent)}
									>
										{#if submittingIntent === 'publish_now'}
											<IconLoader class="h-4 w-4 animate-spin" />
											Publishing…
										{:else}
											Post Now
										{/if}
									</button>
									<button
										type="button"
										class="btn preset-outlined-secondary-500"
										onclick={() => submitComposer('save_draft')}
										disabled={Boolean(submittingIntent) || savingToLibrary}
									>
										{submittingIntent === 'save_draft' ? 'Saving…' : 'Draft'}
									</button>
									<button
										type="button"
										class="btn preset-outlined-primary-500"
										onclick={saveComposerToLibrary}
										disabled={Boolean(submittingIntent) ||
											savingToLibrary ||
											composerMedia.length === 0}
									>
										{savingToLibrary ? 'Saving…' : 'Save to Library'}
									</button>
								</div>
							{/if}
						</div>
					</div>
					<!-- /composer-panel -->
				</dialog>
			{/if}

			<section class="space-y-3">
				<div class="flex flex-wrap items-center justify-between gap-3">
					<div>
						<h3 class="text-base font-semibold">Content Library</h3>
						<p class="text-surface-700-300 mt-1 text-sm">
							Reuse saved image + caption combos for future posts.
						</p>
					</div>
					<div class="flex max-w-full min-w-0 flex-wrap items-center gap-2">
						<div
							role="group"
							aria-label="Content library filter"
							class="bg-surface-200-800/70 border-surface-500/40 inline-flex max-w-full min-w-0 flex-wrap items-center overflow-hidden rounded-lg border"
						>
							<button
								type="button"
								class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${contentLibraryFilter === 'all' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
								aria-pressed={contentLibraryFilter === 'all'}
								onclick={() => {
									contentLibraryFilter = 'all';
									void loadContentLibrary('all');
								}}
							>
								All
							</button>
							<button
								type="button"
								class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${contentLibraryFilter === 'unused' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
								aria-pressed={contentLibraryFilter === 'unused'}
								onclick={() => {
									contentLibraryFilter = 'unused';
									void loadContentLibrary('unused');
								}}
							>
								Unused
							</button>
							<button
								type="button"
								class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${contentLibraryFilter === 'scheduled' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
								aria-pressed={contentLibraryFilter === 'scheduled'}
								onclick={() => {
									contentLibraryFilter = 'scheduled';
									void loadContentLibrary('scheduled');
								}}
							>
								Scheduled
							</button>
							<button
								type="button"
								class={`social-segmented-btn px-3 py-1.5 text-sm transition-colors ${contentLibraryFilter === 'posted' ? 'bg-secondary-500/20 text-secondary-800-200 font-medium' : 'text-surface-700-300 hover:bg-surface-300-700/50'}`}
								aria-pressed={contentLibraryFilter === 'posted'}
								onclick={() => {
									contentLibraryFilter = 'posted';
									void loadContentLibrary('posted');
								}}
							>
								Posted
							</button>
						</div>
					</div>
				</div>
				<div class="card border-surface-300-700 bg-surface-50-950 border p-4">
					<div class="flex flex-wrap items-end gap-3">
						<FileUploadTrigger
							inputId="library-upload-input"
							multiple
							accept="image/jpeg,image/png,image/webp,image/gif"
							disabled={libraryUploading}
							resetOnSelect={true}
							class="btn btn-sm preset-filled-primary-500 justify-center"
							onchange={uploadLibraryFiles}
						>
							{libraryUploading ? 'Uploading…' : 'Upload Images'}
						</FileUploadTrigger>
						{#if libraryUploadFiles.length > 0}
							<div class="text-surface-600-400 text-xs">
								{libraryUploadFiles.length} selected
							</div>
						{/if}
					</div>
					<p class="text-surface-600-400 mt-3 text-xs">
						Upload images here to save them directly into the library, then reuse them in future
						posts.
					</p>
				</div>
				{#if filteredLibraryItems.length === 0}
					<div class="card border-surface-300-700 bg-surface-50-950 border p-4 text-sm">
						No content found for this filter. Save AI-generated drafts from the composer to build
						your library.
					</div>
				{:else}
					<div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
						{#each filteredLibraryItems as item}
							<div class="card border-surface-300-700 bg-surface-50-950 border p-3">
								{#if postPrimaryImageUrl(item)}
									<img
										src={postPrimaryImageUrl(item)}
										alt="Library content preview"
										class="h-36 w-full rounded-lg object-cover"
										loading="lazy"
									/>
								{/if}
								<p class="mt-2 line-clamp-3 text-sm">{captionPreview(item.caption, 150)}</p>
								<div class="text-surface-600-400 mt-2 text-xs">
									{libraryUsageLabel(item)}
								</div>
								<div class="mt-3 flex flex-wrap items-center justify-between gap-2">
									<span class={postTargetClass(item.post_target)}
										>{postTargetLabel(item.post_target)}</span
									>
									<div class="flex items-center gap-1.5">
										<button
											type="button"
											class="btn btn-sm preset-filled-secondary-500"
											onclick={() => applyLibraryItemToComposer(item)}
										>
											Use in Composer
										</button>
										<button
											type="button"
											class="btn-icon btn-icon-sm preset-outlined-error-500"
											onclick={() => requestDeleteLibraryItemConfirmation(item)}
											disabled={Boolean(libraryActionPending[item.id])}
											aria-label="Delete library item"
											title="Delete library item"
										>
											<IconTrash2 class="h-4 w-4" />
										</button>
									</div>
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</section>

			<!-- Enhanced Comments Section -->
			<section class="comments-section space-y-5">
				<!-- Section Header -->
				<div class="comments-header">
					<div class="flex flex-col gap-1">
						<div class="flex items-center gap-2">
							<IconMessageCircle class="text-secondary-400 h-5 w-5" />
							<h3 class="text-lg font-semibold">Comments</h3>
							{#if commentsTotal > 0}
								<span class="comments-count">{commentsTotal}</span>
							{/if}
						</div>
						<p class="text-surface-700-300 text-sm">
							{#if loadingComments}
								<span class="flex items-center gap-2">
									<IconLoader class="h-3.5 w-3.5 animate-spin" />
									Loading comments...
								</span>
							{:else if commentsTotal > 0}
								Showing <span class="text-surface-950-50 font-medium"
									>{commentsPageStart}-{commentsPageEnd}</span
								>
								of <span class="text-surface-950-50 font-medium">{commentsTotal}</span> comments
							{:else}
								Sync to view and reply to comments from your connected accounts
							{/if}
						</p>
					</div>
					<div class="flex max-w-full min-w-0 flex-wrap items-center gap-2">
						{#if commentsTotal > COMMENTS_PAGE_SIZE}
							<div
								class="bg-surface-800/50 flex max-w-full flex-wrap items-center gap-1 rounded-lg p-1"
							>
								<button
									type="button"
									class="pagination-btn"
									onclick={goToPreviousCommentsPage}
									disabled={!hasPreviousCommentsPage || loadingComments || syncingComments}
									aria-label="Previous page"
								>
									<IconChevronLeft class="h-4 w-4" />
								</button>
								<span class="pagination-info">
									{Math.floor(commentsOffset / COMMENTS_PAGE_SIZE) + 1}
								</span>
								<button
									type="button"
									class="pagination-btn"
									onclick={goToNextCommentsPage}
									disabled={!hasNextCommentsPage || loadingComments || syncingComments}
									aria-label="Next page"
								>
									<IconChevronRight class="h-4 w-4" />
								</button>
							</div>
						{/if}
					</div>
				</div>

				{#if loadingComments && comments.length === 0}
					<!-- Loading State -->
					<div class="comments-loading">
						<div class="loading-orb" aria-hidden="true"></div>
						<div class="relative z-10 flex flex-col items-center gap-3">
							<div class="loading-spinner"></div>
							<p class="text-surface-300 text-sm">Loading comments...</p>
						</div>
					</div>
				{:else if !comments.length}
					<!-- Empty State -->
					<div class="comments-empty">
						<div class="empty-orb" aria-hidden="true"></div>
						<div class="empty-icon">
							<IconMessageCircle class="text-surface-300 h-8 w-8" />
						</div>
						<h4 class="text-surface-200 mt-4 text-base font-medium">No comments yet</h4>
						<p class="text-surface-300 mt-1 max-w-xs text-center text-sm">
							Comments from your Facebook and Instagram posts will appear here after syncing.
						</p>
						<button
							type="button"
							class="btn preset-filled-primary-500 mt-4"
							onclick={syncComments}
							disabled={syncingComments}
						>
							<IconRefreshCw class="h-4 w-4 {syncingComments ? 'animate-spin' : ''}" />
							{syncingComments ? 'Syncing...' : 'Sync Comments Now'}
						</button>
					</div>
				{:else}
					<!-- Comments List -->
					<div class="comments-list space-y-10">
						{#each groupedComments as group}
							<div class="post-group space-y-4">
								{#if group.post}
									<div class="post-group-header">
										<div class="linked-post-label">
											<IconMessageCircle class="h-3.5 w-3.5" />
											<span>Discussion on Post</span>
										</div>
										<div class="linked-post-content">
											{#if group.post.image_url}
												<img
													src={group.post.image_url}
													alt="Post thumbnail"
													class="linked-post-thumb"
												/>
											{/if}
											<div class="linked-post-details">
												<p class="linked-post-caption">
													{captionPreview(group.post.caption || '', 140)}
												</p>
												<div class="linked-post-meta">
													<span class="meta-badge">
														{group.post.origin === 'group_social_post'
															? '3FP Published'
															: 'Platform'}
													</span>
													{#if group.post.permalink_url}
														<a
															href={group.post.permalink_url}
															target="_blank"
															rel="noopener noreferrer"
															class="permalink-link"
														>
															<IconExternalLink class="h-3 w-3" />
															<span>View Post</span>
														</a>
													{/if}
												</div>
											</div>
										</div>
									</div>
								{/if}

								<div
									class="post-comments-wrap border-surface-700/50 relative ml-4 border-l-2 pl-4 sm:ml-8 sm:pl-8"
								>
									<div class="post-comments-list space-y-4">
										{#each group.comments as comment, index (comment.id)}
											{@const PlatformIcon = getPlatformIcon(comment.platform)}
											{@const platformGradient = getPlatformColor(comment.platform)}
											{@const relativeTime = formatRelativeTime(comment.commented_at)}

											<article
												class="comment-card"
												style="--stagger: {index}"
												in:fade={{ duration: 200, delay: index * 50 }}
											>
												<!-- Comment Header -->
												<header class="comment-header">
													<div class="comment-author">
														<div class="author-avatar">
															<span class="text-sm font-semibold">
																{commentAuthorLabel(comment).charAt(0).toUpperCase()}
															</span>
														</div>
														<div class="author-info">
															<div class="flex flex-wrap items-center gap-2">
																<span class="author-name">{commentAuthorLabel(comment)}</span>
																<span class="platform-badge bg-gradient-to-r {platformGradient}">
																	<PlatformIcon class="h-3 w-3" />
																	<span>{platformLabel(comment.platform)}</span>
																</span>
															</div>
															<div class="comment-meta flex flex-wrap items-center gap-x-3 gap-y-1">
																<span
																	class="meta-item"
																	title={formatDateTime(comment.commented_at)}
																>
																	{relativeTime || formatDateTime(comment.commented_at)}
																</span>

																{#if comment.can_reply && activeReplyCommentId !== comment.id}
																	<button
																		type="button"
																		class="comment-reply-trigger text-secondary-400 hover:text-secondary-300 inline-flex items-center gap-1 text-xs font-semibold transition-colors"
																		onclick={() => openInlineReply(comment)}
																	>
																		<IconReply class="h-3 w-3" />
																		<span>Reply</span>
																	</button>
																{/if}
															</div>
														</div>
													</div>
													{#if !comment.can_reply}
														<span class="reply-status reply-status--disabled">
															<span>Reply unavailable</span>
														</span>
													{/if}
												</header>

												<!-- Comment Body -->
												<div class="comment-body">
													<p>{comment.body}</p>
												</div>

												<!-- Existing Replies -->
												{#if Array.isArray(comment.replies) && comment.replies.length}
													<div class="replies-section">
														<div class="replies-header">
															<IconReply class="h-3.5 w-3.5" />
															<span
																>{comment.replies.length}
																{comment.replies.length === 1 ? 'Reply' : 'Replies'}</span
															>
														</div>
														<div class="replies-list">
															{#each comment.replies as reply, replyIndex (reply.id)}
																<div
																	class="reply-item"
																	in:slide={{ duration: 200, delay: replyIndex * 50 }}
																>
																	<div class="reply-line" aria-hidden="true"></div>
																	<div class="reply-content">
																		<p class="reply-text">{reply.body}</p>
																		<div class="reply-footer">
																			<span
																				class="reply-status-badge {getReplyStatusClass(
																					reply.status
																				)}"
																			>
																				{reply.status || 'sent'}
																			</span>
																			<span class="reply-time"
																				>{formatDateTime(reply.created_at)}</span
																			>
																		</div>
																	</div>
																</div>
															{/each}
														</div>
													</div>
												{/if}

												<!-- Reply Input -->
												{#if comment.can_reply && activeReplyCommentId === comment.id}
													<div class="reply-composer mt-4" in:slide={{ duration: 200 }}>
														<div class="reply-composer-line" aria-hidden="true"></div>
														<div class="reply-composer-content">
															<div class="reply-input-wrapper">
																<textarea
																	class="reply-textarea"
																	aria-label={`Reply to ${commentAuthorLabel(comment)}`}
																	placeholder="Write a reply..."
																	value={replyDrafts[comment.id] || ''}
																	oninput={(event) =>
																		updateReplyDraft(comment.id, event.currentTarget.value)}
																	rows="2"></textarea>
																<div class="reply-actions">
																	<div class="flex flex-wrap items-center gap-2">
																		<button
																			type="button"
																			class="ai-reply-btn"
																			onclick={(event) => generateReplyDraft(comment, event)}
																			disabled={Boolean(aiReplyPending[comment.id])}
																		>
																			{#if aiReplyPending[comment.id]}
																				<IconLoader class="h-3.5 w-3.5 animate-spin" />
																				<span>Generating...</span>
																			{:else}
																				<IconSparkles class="h-3.5 w-3.5" />
																				<span>AI Reply</span>
																			{/if}
																		</button>
																		<button
																			type="button"
																			class="btn btn-sm text-surface-400 hover:text-surface-100"
																			onclick={() => (activeReplyCommentId = null)}
																		>
																			Cancel
																		</button>
																	</div>
																	<button
																		type="button"
																		class="send-reply-btn"
																		onclick={() => sendReply(comment.id)}
																		disabled={!String(replyDrafts[comment.id] || '').trim() ||
																			Boolean(replyPending[comment.id]) ||
																			Boolean(aiReplyPending[comment.id])}
																	>
																		{#if replyPending[comment.id]}
																			<IconLoader class="h-4 w-4 animate-spin" />
																		{:else}
																			<IconSend class="h-4 w-4" />
																		{/if}
																		<span
																			>{replyPending[comment.id]
																				? 'Sending...'
																				: 'Send Reply'}</span
																		>
																	</button>
																</div>
															</div>
														</div>
													</div>
												{/if}
											</article>
										{/each}
									</div>
								</div>
							</div>
						{/each}
					</div>

					<!-- Bottom Pagination -->
					{#if commentsTotal > COMMENTS_PAGE_SIZE}
						<div class="comments-pagination-footer">
							<div class="flex max-w-full min-w-0 flex-wrap items-center justify-center gap-2">
								<button
									type="button"
									class="pagination-btn pagination-btn--wide"
									onclick={goToPreviousCommentsPage}
									disabled={!hasPreviousCommentsPage || loadingComments}
								>
									<IconChevronLeft class="h-4 w-4" />
									<span>Previous</span>
								</button>
								<span class="pagination-text">
									Page {Math.floor(commentsOffset / COMMENTS_PAGE_SIZE) + 1} of {Math.ceil(
										commentsTotal / COMMENTS_PAGE_SIZE
									)}
								</span>
								<button
									type="button"
									class="pagination-btn pagination-btn--wide"
									onclick={goToNextCommentsPage}
									disabled={!hasNextCommentsPage || loadingComments}
								>
									<span>Next</span>
									<IconChevronRight class="h-4 w-4" />
								</button>
							</div>
						</div>
					{/if}
				{/if}
			</section>
		{/if}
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
			returnFocusEl={confirmDialogConfig.returnFocusEl}
			onConfirm={confirmDialogConfig.onConfirm}
			onCancel={confirmDialogConfig.onCancel}
		/>
		<UnsavedNavigationDialog
			open={leaveConfirmOpen}
			title="Leave Social Media Studio?"
			description="You have unsaved changes in your post composer. If you leave now, your post edits will be lost."
			confirmLabel="Leave studio"
			cancelLabel="Stay in studio"
			onConfirm={unsavedNavigationGuard.confirmLeave}
			onCancel={unsavedNavigationGuard.cancelLeave}
		/>
	</section>
{/if}

<style>
	/* ─── Composer Modal ─── */

	.composer-dialog {
		position: fixed;
		inset: auto 0 env(safe-area-inset-bottom);
		margin: 0 auto;
		width: 100%;
		max-width: 42rem;
		max-height: 95dvh;
		padding: 0;
		background: transparent;
	}

	.composer-dialog::backdrop {
		background: rgb(0 0 0 / 85%);
	}

	.composer-panel {
		max-height: 95dvh;
		display: flex;
		flex-direction: column;
		background: var(--color-surface-900);
		color-scheme: dark;
		border: 1px solid var(--color-surface-700);
		overflow: hidden;
	}

	@media (min-width: 640px) {
		.composer-dialog {
			inset: 0;
			margin: auto;
		}

		.composer-dialog,
		.composer-panel {
			max-height: 90dvh;
		}
	}

	@media (min-width: 1024px) {
		.composer-dialog {
			max-width: 64rem;
		}
	}

	/* Header */
	.composer-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 1.125rem 1.25rem 1rem;
		border-bottom: 1px solid color-mix(in oklab, var(--color-surface-700) 50%, transparent);
		flex-shrink: 0;
	}

	.composer-header-icon {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		border-radius: 0.625rem;
		background: color-mix(in oklab, var(--color-secondary-500) 18%, transparent);
		color: var(--color-secondary-300);
		flex-shrink: 0;
	}

	.composer-title {
		font-size: 1rem;
		font-weight: 700;
		line-height: 1.25;
		color: var(--color-surface-50);
	}

	.composer-subtitle {
		font-size: 0.75rem;
		color: var(--color-surface-400);
		margin-top: 0.125rem;
	}

	.composer-generating-badge {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.25rem 0.625rem;
		border-radius: 9999px;
		font-size: 0.6875rem;
		font-weight: 500;
		color: var(--color-secondary-300);
		background: color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-secondary-500) 30%, transparent);
		animation: pulse 2s infinite;
	}

	.composer-close-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		border-radius: 0.5rem;
		color: var(--color-surface-400);
		transition:
			background 0.15s,
			color 0.15s;
	}

	.composer-close-btn:hover {
		background: color-mix(in oklab, var(--color-surface-700) 60%, transparent);
		color: var(--color-surface-100);
	}

	/* Feedback banner */
	.composer-feedback {
		padding: 0.625rem 1.25rem;
		font-size: 0.8125rem;
		font-weight: 500;
		flex-shrink: 0;
	}

	.composer-feedback--error {
		background: color-mix(in oklab, var(--color-error-500) 12%, transparent);
		color: var(--color-error-300);
		border-bottom: 1px solid color-mix(in oklab, var(--color-error-500) 25%, transparent);
	}

	.composer-feedback--success {
		background: color-mix(in oklab, var(--color-success-500) 12%, transparent);
		color: var(--color-success-300);
		border-bottom: 1px solid color-mix(in oklab, var(--color-success-500) 25%, transparent);
	}

	/* Body layout */
	.composer-body {
		display: flex;
		flex-direction: column;
		overflow-y: auto;
		flex: 1;
		min-height: 0;
	}

	@media (min-width: 1024px) {
		.composer-body {
			flex-direction: row;
			overflow: hidden;
		}
	}

	.composer-form {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 1.125rem;
		padding: 1.25rem;
		overflow-y: auto;
		min-height: 0;
		scrollbar-gutter: stable;
	}

	@media (max-width: 1023px) {
		.composer-form--mobile-hidden {
			display: none;
		}
	}

	@media (min-width: 1024px) {
		.composer-form--hidden {
			display: none;
		}
	}

	/* ─── AI Draft Disclosure & Panel ─── */
	.ai-draft-disclosure {
		border: 1px solid var(--color-surface-700);
		background: var(--color-surface-950);
	}

	.ai-draft-disclosure__summary {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		min-height: 2.75rem;
		padding: 0.625rem 0.875rem;
		background: var(--color-surface-900);
		color: var(--color-surface-50);
		font-size: 0.8125rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		cursor: pointer;
		list-style: none;
		user-select: none;
		transition: background 0.15s;
	}

	.ai-draft-disclosure__summary::-webkit-details-marker {
		display: none;
	}

	.ai-draft-disclosure__summary:hover {
		background: var(--color-surface-800);
	}

	.ai-draft-disclosure[open] .ai-draft-disclosure__summary {
		border-bottom: 1px solid var(--color-surface-700);
	}

	.ai-draft-disclosure__title {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--color-primary-400);
	}

	.ai-draft-disclosure__meta {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		color: var(--color-surface-300);
		font-size: 0.6875rem;
		font-weight: 600;
		letter-spacing: 0.04em;
	}

	.ai-draft-disclosure__chevron {
		display: inline-flex;
		align-items: center;
		transition: transform 0.15s ease;
	}

	.ai-draft-disclosure[open] .ai-draft-disclosure__chevron {
		transform: rotate(90deg);
	}

	.ai-draft-panel {
		background: var(--color-surface-950);
		transition: box-shadow 0.3s;
	}

	.ai-draft-panel--active {
		box-shadow:
			0 0 28px -6px color-mix(in oklab, var(--color-secondary-500) 35%, transparent),
			inset 0 1px 0 color-mix(in oklab, white 3%, transparent);
		animation: ai-shimmer 2.5s linear infinite;
	}

	@keyframes ai-shimmer {
		0%,
		100% {
			border-color: color-mix(in oklab, var(--color-secondary-500) 30%, transparent);
		}
		50% {
			border-color: color-mix(in oklab, var(--color-secondary-400) 55%, transparent);
		}
	}

	@keyframes typing-bounce {
		0%,
		60%,
		100% {
			transform: translateY(0);
			opacity: 0.5;
		}
		30% {
			transform: translateY(-0.1875rem);
			opacity: 1;
		}
	}

	.ai-draft-panel__body {
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.625rem;
	}

	.ai-draft-panel__thread {
		display: flex;
		flex-direction: column;
		gap: 0.625rem;
		max-height: 18rem;
		overflow-y: auto;
		padding-right: 0.125rem;
	}

	.ai-draft-panel__welcome {
		display: flex;
		justify-content: flex-start;
	}

	.ai-draft-panel__bubble {
		max-width: 34rem;
		padding: 0.7rem 0.85rem;
		border-radius: 1rem;
		border-top-left-radius: 0.25rem;
		background: color-mix(in oklab, var(--color-surface-800) 50%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 12%, transparent);
	}

	.ai-draft-panel__bubble-header {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin-bottom: 0.4rem;
	}

	.ai-draft-panel__bubble-avatar {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 1.5rem;
		height: 1.5rem;
		border-radius: 9999px;
		background: linear-gradient(
			135deg,
			var(--color-primary-500),
			color-mix(in oklab, var(--color-primary-500) 70%, var(--color-secondary-500) 30%)
		);
		color: white;
		box-shadow: 0 2px 8px color-mix(in oklab, var(--color-primary-500) 30%, transparent);
	}

	.ai-draft-panel__bubble-meta {
		display: flex;
		align-items: baseline;
		gap: 0.45rem;
		min-width: 0;
	}

	.ai-draft-panel__bubble-label {
		font-size: 0.75rem;
		font-weight: 600;
		line-height: 1.2;
		letter-spacing: -0.01em;
	}

	.ai-draft-panel__bubble-kicker {
		font-size: 0.625rem;
		color: var(--color-surface-400);
		white-space: nowrap;
	}

	.ai-draft-panel__bubble-text {
		font-size: 0.8rem;
		line-height: 1.45;
		color: var(--color-surface-100);
	}

	.ai-draft-panel__thread-actions {
		display: flex;
		justify-content: flex-end;
	}

	.ai-draft-panel__clear-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.35rem;
		padding: 0.3rem 0.5rem;
		border-radius: 9999px;
		background: transparent;
		color: color-mix(in oklab, var(--color-surface-300) 70%, transparent);
		font-size: 0.65rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		transition: all 150ms ease;
	}

	.ai-draft-panel__clear-btn:hover {
		background: color-mix(in oklab, var(--color-surface-500) 15%, transparent);
		color: var(--color-surface-200);
	}

	.ai-draft-panel__composer {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 0.625rem;
		align-items: end;
	}

	.ai-draft-panel__textarea {
		min-height: 5.5rem;
	}

	.ai-draft-panel__composer-hint {
		font-size: 0.6875rem;
		color: var(--color-surface-500);
	}

	.ai-draft-panel__messages {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.ai-draft-panel__message {
		display: flex;
		gap: 0.625rem;
		align-items: flex-start;
	}

	.ai-draft-panel__message--user {
		flex-direction: row-reverse;
	}

	.ai-draft-panel__message-avatar {
		flex-shrink: 0;
		width: 1.75rem;
		height: 1.75rem;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 9999px;
		background: color-mix(in oklab, var(--color-surface-700) 40%, transparent);
		color: color-mix(in oklab, var(--color-surface-300) 80%, transparent);
	}

	.ai-draft-panel__message--assistant .ai-draft-panel__message-avatar {
		background: linear-gradient(
			135deg,
			var(--color-primary-500),
			color-mix(in oklab, var(--color-primary-500) 70%, var(--color-secondary-500) 30%)
		);
		color: white;
	}

	.ai-draft-panel__message-avatar-text {
		font-size: 0.5625rem;
		font-weight: 600;
		letter-spacing: 0.02em;
	}

	.ai-draft-panel__message-content {
		flex: 1;
		max-width: calc(100% - 3rem);
		padding: 0.75rem 0.875rem;
		border-radius: 0.75rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-500) 12%, transparent);
	}

	.ai-draft-panel__message--assistant .ai-draft-panel__message-content {
		background: color-mix(in oklab, var(--color-surface-800) 50%, transparent);
		border-top-left-radius: 0.25rem;
	}

	.ai-draft-panel__message--user .ai-draft-panel__message-content {
		background: color-mix(in oklab, var(--color-primary-500) 12%, transparent);
		border-color: color-mix(in oklab, var(--color-primary-500) 25%, transparent);
		border-top-right-radius: 0.25rem;
	}

	.ai-draft-panel__message-text {
		font-size: 0.8125rem;
		line-height: 1.5;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.ai-draft-panel__typing {
		display: flex;
		gap: 0.25rem;
		padding: 0.25rem 0;
	}

	.ai-draft-panel__typing span {
		width: 0.5rem;
		height: 0.5rem;
		border-radius: 9999px;
		background: color-mix(in oklab, var(--color-surface-400) 60%, transparent);
		animation: typing-bounce 1.4s ease-in-out infinite;
	}

	.ai-draft-panel__typing span:nth-child(1) {
		animation-delay: 0ms;
	}

	.ai-draft-panel__typing span:nth-child(2) {
		animation-delay: 160ms;
	}

	.ai-draft-panel__typing span:nth-child(3) {
		animation-delay: 320ms;
	}

	.ai-draft-panel__send-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.75rem;
		height: 2.75rem;
		border-radius: 9999px;
		background: var(--color-secondary-600);
		color: white;
		transition:
			background 0.2s,
			box-shadow 0.2s;
	}

	.ai-draft-panel__send-btn:hover:not(:disabled) {
		background: var(--color-secondary-500);
		box-shadow: 0 0 22px -4px color-mix(in oklab, var(--color-secondary-500) 55%, transparent);
	}

	.ai-draft-panel__send-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.ai-draft-panel__row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
	}

	.ai-draft-panel__controls {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.75rem;
		align-items: start;
	}

	@media (max-width: 767px) {
		.ai-draft-panel__controls {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	.ai-style-label {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		flex-grow: 1;
		min-width: 0;
	}

	.ai-style-select {
		padding: 0.375rem 0.625rem;
		border-radius: 0.5rem;
		font-size: 0.8125rem;
		background: color-mix(in oklab, var(--color-surface-800) 80%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-secondary-500) 20%, transparent);
		color: var(--color-surface-100);
		min-width: min(10rem, 100%);
		max-width: 100%;
	}

	.ai-style-description {
		font-size: 0.75rem;
		line-height: 1.3;
		color: color-mix(in oklab, var(--color-surface-100) 78%, transparent);
		min-height: 2rem;
	}

	/* ─── Field helpers ─── */
	.field-group {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.field-label {
		font-size: 0.6875rem;
		font-weight: 600;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--color-surface-400);
	}

	.field-label-sm {
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-surface-400);
		letter-spacing: 0.05em;
		text-transform: uppercase;
	}

	.field-optional {
		font-weight: 400;
		text-transform: none;
		letter-spacing: 0;
		opacity: 0.55;
	}

	/* ─── Platform chips ─── */
	.platform-toggles {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.platform-chip {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.875rem;
		border-radius: 9999px;
		font-size: 0.8125rem;
		font-weight: 500;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 50%, transparent);
		background: color-mix(in oklab, var(--color-surface-800) 60%, transparent);
		color: var(--color-surface-300);
		transition: all 0.15s;
		cursor: pointer;
	}

	.platform-chip:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-surface-700) 60%, transparent);
		border-color: var(--color-surface-500);
	}

	.platform-chip--active {
		background: color-mix(in oklab, var(--color-primary-500) 18%, var(--color-surface-900) 82%);
		border-color: color-mix(in oklab, var(--color-primary-500) 60%, transparent);
		color: var(--color-primary-300);
		box-shadow: 0 0 14px -4px color-mix(in oklab, var(--color-primary-500) 40%, transparent);
	}

	.platform-chip--disabled {
		opacity: 0.38;
		cursor: not-allowed;
	}

	.platform-chip__icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 1.125rem;
		height: 1.125rem;
		border-radius: 0.3125rem;
		font-size: 0.75rem;
		font-weight: 800;
		line-height: 1;
		flex-shrink: 0;
	}

	.platform-chip__icon--fb {
		background: #1877f2;
		color: white;
	}

	.platform-chip__icon--ig {
		background: linear-gradient(
			135deg,
			#f09433 0%,
			#e6683c 25%,
			#dc2743 50%,
			#cc2366 75%,
			#bc1888 100%
		);
		color: white;
	}

	.platform-chip__check {
		margin-left: 0.125rem;
		opacity: 0.8;
	}

	/* ─── Form inputs ─── */
	.composer-input,
	.composer-textarea {
		width: 100%;
		border-radius: 0.625rem;
		font-size: 0.875rem;
		background: color-mix(in oklab, var(--color-surface-800) 70%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 50%, transparent);
		color: var(--color-surface-100);
		transition:
			border-color 0.15s,
			box-shadow 0.15s;
	}

	.composer-input:focus,
	.composer-textarea:focus {
		border-color: color-mix(in oklab, var(--color-secondary-500) 60%, transparent);
		box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
	}

	.composer-input:focus:not(:focus-visible),
	.composer-textarea:focus:not(:focus-visible) {
		outline: none;
	}

	.composer-input:focus-visible,
	.composer-textarea:focus-visible {
		outline: 2px solid light-dark(var(--color-surface-950), var(--color-primary-500));
		outline-offset: 2px;
	}

	.composer-input {
		max-width: 100%;
		min-width: 0;
		padding: 0.5625rem 0.75rem;
	}

	.composer-textarea {
		resize: vertical;
		padding: 0.625rem 0.75rem;
		line-height: 1.5;
	}

	.composer-textarea--tall {
		min-height: 7rem;
	}

	/* ─── Media drop zone ─── */
	.composer-form :global(.media-drop-zone) {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		width: 100%;
		padding: 1.25rem;
		border: 2px dashed color-mix(in oklab, var(--color-surface-600) 55%, transparent);
		background: color-mix(in oklab, var(--color-surface-800) 30%, transparent);
		color: var(--color-surface-300);
		cursor: pointer;
		transition:
			border-color 0.2s,
			background 0.2s;
	}

	.composer-form :global(.media-drop-zone:hover),
	.composer-form :global(.media-drop-zone--active) {
		border-color: color-mix(in oklab, var(--color-secondary-500) 50%, transparent);
		background: color-mix(in oklab, var(--color-secondary-500) 6%, transparent);
	}

	.media-queued-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		border-radius: 0.5rem;
		background: color-mix(in oklab, var(--color-surface-700) 30%, transparent);
		color: var(--color-surface-400);
	}

	.media-thumbs {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.media-thumb {
		position: relative;
		width: 4.5rem;
		height: 4.5rem;
		border-radius: 0.5rem;
		overflow: hidden;
		background: color-mix(in oklab, var(--color-surface-700) 50%, transparent);
		display: flex;
		align-items: center;
		justify-content: center;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 40%, transparent);
	}

	.media-thumb__img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.media-thumb__remove {
		position: absolute;
		top: 0.25rem;
		right: 0.25rem;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 1.25rem;
		height: 1.25rem;
		border-radius: 9999px;
		background: rgba(0, 0, 0, 0.6);
		color: white;
		transition: background 0.15s;
	}

	.media-thumb__remove:hover {
		background: color-mix(in oklab, var(--color-error-500) 70%, black 30%);
	}

	.ai-generated-history {
		display: flex;
		flex-direction: column;
		gap: 0.625rem;
		padding-top: 0.25rem;
	}

	.ai-generated-history__header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.375rem 0.75rem;
	}

	.ai-generated-history__hint {
		font-size: 0.75rem;
		color: var(--color-surface-400);
	}

	.ai-generated-history__grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
		gap: 0.75rem;
	}

	.ai-generated-history__card {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		padding: 0.5rem;
		border-radius: 0.75rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 45%, transparent);
		background: color-mix(in oklab, var(--color-surface-900) 72%, transparent);
	}

	.ai-generated-history__card--selected {
		border-color: color-mix(in oklab, var(--color-primary-500) 70%, transparent);
		box-shadow: 0 0 0 1px color-mix(in oklab, var(--color-primary-500) 20%, transparent);
	}

	.ai-generated-history__preview {
		display: block;
		width: 100%;
		overflow: hidden;
		border-radius: 0.625rem;
		background: color-mix(in oklab, var(--color-surface-800) 70%, transparent);
	}

	.ai-generated-history__image {
		width: 100%;
		aspect-ratio: 4 / 5;
		object-fit: cover;
	}

	.ai-generated-history__actions {
		display: flex;
		gap: 0.5rem;
	}

	.ai-generated-history__btn {
		flex: 1;
		padding: 0.375rem 0.5rem;
		border-radius: 0.5rem;
		font-size: 0.75rem;
		font-weight: 600;
		background: color-mix(in oklab, var(--color-primary-500) 18%, transparent);
		color: var(--color-primary-300);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 35%, transparent);
	}

	.ai-generated-history__btn:disabled {
		opacity: 0.7;
		cursor: not-allowed;
	}

	.ai-generated-history__icon-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		border-radius: 0.5rem;
		background: color-mix(in oklab, var(--color-error-500) 12%, transparent);
		color: var(--color-error-300);
		border: 1px solid color-mix(in oklab, var(--color-error-500) 30%, transparent);
		flex-shrink: 0;
	}

	.ai-generated-history__icon-btn:disabled {
		opacity: 0.7;
		cursor: not-allowed;
	}

	.ai-generated-history__icon-btn:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-error-500) 20%, transparent);
	}

	.comment-context {
		background: color-mix(in oklab, var(--color-surface-800) 35%, transparent);
	}

	.comment-context__row {
		display: flex;
		align-items: flex-start;
		gap: 0.625rem;
	}

	.comment-context__image {
		width: 3.25rem;
		height: 3.25rem;
		flex-shrink: 0;
		border-radius: 0.375rem;
		object-fit: cover;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 40%, transparent);
	}

	/* ─── Tips ─── */
	.composer-tip {
		padding: 0.5rem 0.75rem;
		border-radius: 0.5rem;
		font-size: 0.75rem;
	}

	.composer-tip--warn {
		background: color-mix(in oklab, var(--color-warning-500) 12%, transparent);
		color: var(--color-warning-300);
		border: 1px solid color-mix(in oklab, var(--color-warning-500) 25%, transparent);
	}

	/* ─── Schedule row ─── */
	.schedule-row {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	@media (min-width: 480px) {
		.schedule-row {
			flex-direction: row;
			flex-wrap: wrap;
			align-items: center;
		}
	}

	.schedule-row__input-wrap {
		position: relative;
		flex: 1;
		min-width: 0;
		max-width: 100%;
	}

	.schedule-row__input-wrap :global(svg.schedule-row__icon) {
		position: absolute;
		left: 0.625rem;
		top: 50%;
		transform: translateY(-50%);
		color: var(--color-surface-500);
		pointer-events: none;
	}

	.schedule-row__input {
		padding-left: 2.125rem;
	}

	.schedule-row__meta {
		display: flex;
		align-items: center;
		flex-shrink: 0;
		max-width: 100%;
	}

	.schedule-slot-badge {
		display: inline-flex;
		align-items: center;
		gap: 0.3125rem;
		padding: 0.3125rem 0.625rem;
		border-radius: 9999px;
		font-size: 0.75rem;
		font-weight: 500;
		color: var(--color-success-300);
		background: color-mix(in oklab, var(--color-success-500) 14%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-success-500) 28%, transparent);
		white-space: nowrap;
	}

	.schedule-slot-hint {
		font-size: 0.75rem;
		color: var(--color-surface-500);
		white-space: nowrap;
	}

	/* ─── Preview pane ─── */
	.composer-mobile-preview-row {
		display: none;
	}

	.composer-mobile-preview-toggle {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 44px;
		gap: 0.375rem;
		padding: 0.5rem 0.875rem;
		border-radius: 9999px;
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--color-primary-300);
		background: color-mix(in oklab, var(--color-primary-500) 15%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 35%, transparent);
	}

	.composer-preview {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding: 1.25rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-700) 50%, transparent);
	}

	.composer-preview__header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}

	.composer-preview-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.25rem 0.5rem;
		border-radius: 9999px;
		font-size: 0.6875rem;
		font-weight: 600;
		color: var(--color-primary-300);
		background: color-mix(in oklab, var(--color-primary-500) 15%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 35%, transparent);
		transition: background 0.15s;
	}

	.composer-preview-toggle:hover {
		background: color-mix(in oklab, var(--color-primary-500) 22%, transparent);
	}

	.composer-preview-toggle--mobile {
		justify-content: center;
		min-height: 44px;
		gap: 0.375rem;
		padding: 0.5rem 0.875rem;
		font-size: 0.75rem;
	}

	@media (max-width: 1023px) {
		.composer-mobile-preview-row {
			display: flex;
			justify-content: flex-end;
			padding: 0.625rem 1.25rem 0;
		}

		.composer-preview {
			display: none;
		}

		.composer-preview--mobile-open {
			display: flex;
			flex: 1 0 auto;
			width: 100%;
			border-top: none;
		}

		.composer-preview-toggle--desktop {
			display: none;
		}

		.composer-preview-toggle--mobile {
			display: inline-flex;
		}
	}

	@media (min-width: 1024px) {
		.composer-mobile-preview-row {
			display: none;
		}

		.composer-preview-toggle--mobile {
			display: none;
		}
	}

	@media (min-width: 1024px) {
		.composer-preview {
			width: 16rem;
			flex-shrink: 0;
			min-height: 0;
			border-top: none;
			border-left: 1px solid color-mix(in oklab, var(--color-surface-700) 50%, transparent);
			overflow-y: auto;
			background: color-mix(in oklab, var(--color-surface-950) 60%, transparent);
		}
	}

	.composer-preview__header .preview-label {
		margin: 0;
		font-size: 0.6875rem;
		font-weight: 600;
		line-height: 1.2;
		letter-spacing: 0.1em;
		text-transform: uppercase;
		color: var(--color-surface-500);
	}

	.preview-platform-badge {
		font-size: 0.6875rem;
		font-weight: 500;
		color: var(--color-secondary-400);
		padding: 0.1875rem 0.5rem;
		background: color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
		border-radius: 9999px;
	}

	.composer-preview__image-wrap {
		border-radius: 0.625rem;
		overflow: hidden;
		background: color-mix(in oklab, var(--color-surface-800) 60%, transparent);
		aspect-ratio: 4 / 5;
		border: 1px solid color-mix(in oklab, var(--color-surface-700) 40%, transparent);
	}

	.composer-preview__image {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.composer-preview__image--expanded {
		object-fit: contain;
		background: color-mix(in oklab, var(--color-surface-950) 90%, transparent);
	}

	.composer-preview__placeholder {
		width: 100%;
		height: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		color: var(--color-surface-500);
	}

	.composer-preview__caption {
		font-size: 0.8125rem;
		color: var(--color-surface-200);
		line-height: 1.5;
		min-height: 2.5rem;
	}

	.composer-preview__caption-text {
		font-size: 0.875rem;
		line-height: 1.55;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.composer-preview__time {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.6875rem;
		font-weight: 500;
		color: var(--color-surface-400);
		padding: 0.25rem 0.625rem;
		background: color-mix(in oklab, var(--color-surface-700) 35%, transparent);
		border-radius: 0.375rem;
		align-self: flex-start;
	}

	.composer-body--preview-expanded {
		display: flex;
	}

	@media (min-width: 1024px) {
		.composer-body--preview-expanded {
			display: block;
		}
	}

	.composer-preview--expanded {
		width: 100%;
		border-top: none;
		border-left: none;
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent);
	}

	.composer-preview--expanded .composer-preview__image-wrap {
		aspect-ratio: auto;
		height: min(65dvh, 42rem);
	}

	/* ─── Footer ─── */
	.composer-footer {
		display: flex;
		flex-direction: column;
		align-items: stretch;
		justify-content: flex-start;
		gap: 0.5rem;
		padding: 0.875rem;
		padding-bottom: calc(0.875rem + env(safe-area-inset-bottom));
		border-top: 1px solid color-mix(in oklab, var(--color-surface-700) 50%, transparent);
		background: color-mix(in oklab, var(--color-surface-900) 80%, transparent);
		flex-shrink: 0;
		position: sticky;
		bottom: 0;
		z-index: 2;
	}

	.composer-footer__actions {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.5rem;
		width: 100%;
	}

	.composer-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.4375rem;
		padding: 0.5625rem 1.125rem;
		border-radius: 9999px;
		font-size: 0.875rem;
		font-weight: 600;
		transition: all 0.18s;
		white-space: nowrap;
	}

	.composer-footer .composer-btn--ghost {
		width: 100%;
	}

	@media (min-width: 640px) {
		.composer-footer {
			flex-direction: row;
			flex-wrap: wrap;
			align-items: center;
			justify-content: space-between;
			gap: 0.625rem;
			padding-bottom: 0.875rem;
			position: static;
		}

		.composer-footer__actions {
			display: flex;
			flex-wrap: wrap;
			width: auto;
		}

		.composer-footer .composer-btn--ghost {
			width: auto;
		}
	}

	.composer-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.composer-btn--ghost {
		color: var(--color-surface-400);
		background: transparent;
	}

	.composer-btn--ghost:hover:not(:disabled) {
		color: var(--color-surface-200);
		background: color-mix(in oklab, var(--color-surface-700) 40%, transparent);
	}

	.composer-btn--schedule {
		background: color-mix(in oklab, var(--color-secondary-500) 20%, var(--color-surface-800) 80%);
		color: var(--color-secondary-300);
		border: 1px solid color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
	}

	.composer-btn--schedule:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-secondary-500) 30%, var(--color-surface-800) 70%);
		box-shadow: 0 0 18px -4px color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
	}

	.composer-btn--publish {
		background: var(--color-primary-500);
		color: var(--color-primary-950);
		font-weight: 700;
	}

	.composer-btn--publish:hover:not(:disabled) {
		background: var(--color-primary-400);
		box-shadow: 0 0 20px -4px color-mix(in oklab, var(--color-primary-500) 50%, transparent);
	}

	/* Pulse animation */
	@keyframes pulse {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.65;
		}
	}

	/* ─── Legacy unused classes kept for safety ─── */
	.ai-panel {
		border: 1px solid color-mix(in oklab, var(--color-secondary-500) 30%, transparent);
		background: color-mix(in oklab, var(--color-secondary-500) 8%, var(--color-surface-900) 92%);
	}

	.ai-panel-header {
		border-bottom: 1px solid color-mix(in oklab, var(--color-secondary-500) 20%, transparent);
		background: color-mix(in oklab, var(--color-secondary-500) 12%, transparent);
		color: var(--color-secondary-300);
	}

	/* ─── Enhanced Comments Section ─── */
	.comments-section {
		--comment-card-bg: color-mix(
			in oklab,
			var(--color-surface-900) 95%,
			var(--color-primary-500) 5%
		);
		--comment-card-border: color-mix(
			in oklab,
			var(--color-surface-700) 50%,
			var(--color-surface-600) 50%
		);
		--reply-line-color: color-mix(in oklab, var(--color-secondary-500) 30%, transparent);
	}

	.comments-header {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
		padding-bottom: 1rem;
		border-bottom: 1px solid color-mix(in oklab, var(--color-surface-700) 40%, transparent);
	}

	.comments-count {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 1.5rem;
		height: 1.5rem;
		padding: 0 0.5rem;
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--color-surface-100);
		background: color-mix(in oklab, var(--color-secondary-500) 20%, transparent);
		border-radius: 9999px;
	}

	.pagination-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2rem;
		height: 2rem;
		border-radius: 0.5rem;
		color: var(--color-surface-300);
		background: color-mix(in oklab, var(--color-surface-700) 30%, transparent);
		transition: all 0.15s ease;
	}

	.pagination-btn:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-surface-600) 40%, transparent);
		color: var(--color-surface-100);
	}

	.pagination-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

	.pagination-btn--wide {
		width: auto;
		padding: 0 0.875rem;
		gap: 0.375rem;
		font-size: 0.875rem;
	}

	.pagination-info {
		min-width: 2rem;
		text-align: center;
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-surface-300);
	}

	.pagination-text {
		font-size: 0.875rem;
		color: var(--color-surface-400);
	}

	.sync-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 1rem;
		border-radius: 0.75rem;
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-primary-300);
		background: color-mix(in oklab, var(--color-primary-500) 12%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 25%, transparent);
		transition: all 0.15s ease;
	}

	.sync-btn:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-primary-500) 20%, transparent);
		box-shadow: 0 0 16px -4px color-mix(in oklab, var(--color-primary-500) 30%, transparent);
	}

	.sync-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	/* Loading State */
	.comments-loading {
		position: relative;
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 16rem;
		border-radius: 1rem;
		background: var(--comment-card-bg);
		color-scheme: dark;
		border: 1px solid var(--comment-card-border);
		overflow: hidden;
	}

	.loading-orb {
		position: absolute;
		inset: 0;
		background: radial-gradient(
			ellipse 60% 50% at 50% 50%,
			color-mix(in oklab, var(--color-secondary-500) 8%, transparent),
			transparent 70%
		);
		animation: pulse-orb 3s ease-in-out infinite;
	}

	.loading-spinner {
		width: 2.5rem;
		height: 2.5rem;
		border: 2px solid color-mix(in oklab, var(--color-secondary-500) 20%, transparent);
		border-top-color: var(--color-secondary-500);
		border-radius: 50%;
		animation: spin 1s linear infinite;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	@keyframes pulse-orb {
		0%,
		100% {
			opacity: 0.5;
		}
		50% {
			opacity: 1;
		}
	}

	/* Empty State */
	.comments-empty {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		min-height: 18rem;
		padding: 2rem;
		border-radius: 1rem;
		background: var(--comment-card-bg);
		color-scheme: dark;
		border: 1px solid var(--comment-card-border);
		overflow: hidden;
	}

	.empty-orb {
		position: absolute;
		inset: 0;
		background: radial-gradient(
			ellipse 60% 50% at 50% 60%,
			color-mix(in oklab, var(--color-primary-500) 8%, transparent),
			transparent 70%
		);
	}

	.empty-icon {
		position: relative;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 4rem;
		height: 4rem;
		border-radius: 1rem;
		background: color-mix(in oklab, var(--color-surface-800) 60%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 30%, transparent);
	}

	/* Comments List */
	.comments-list {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.post-group {
		position: relative;
	}

	.comment-card {
		position: relative;
		padding: 1.25rem;
		border-radius: 1rem;
		background: var(--comment-card-bg);
		color-scheme: dark;
		border: 1px solid var(--comment-card-border);
		animation: comment-in 400ms ease both;
		animation-delay: calc(var(--stagger, 0) * 60ms);
		transition:
			border-color 0.2s ease,
			box-shadow 0.2s ease;
	}

	.comment-card:hover {
		border-color: color-mix(in oklab, var(--color-surface-600) 70%, var(--color-secondary-500) 30%);
		box-shadow: 0 4px 20px -4px color-mix(in oklab, var(--color-surface-950) 80%, transparent);
	}

	@keyframes comment-in {
		from {
			opacity: 0;
			transform: translateY(12px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	/* Comment Header */
	.comment-header {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 0.75rem;
		margin-bottom: 1rem;
	}

	.comment-author {
		display: flex;
		align-items: center;
		gap: 0.875rem;
		min-width: 0;
	}

	.author-avatar {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 2.5rem;
		height: 2.5rem;
		border-radius: 0.75rem;
		background: linear-gradient(135deg, var(--color-primary-600), var(--color-secondary-600));
		color: white;
		flex-shrink: 0;
		box-shadow: 0 2px 8px -2px color-mix(in oklab, var(--color-primary-500) 40%, transparent);
	}

	.author-info {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}

	.author-name {
		font-weight: 600;
		color: var(--color-surface-100);
		font-size: 0.9375rem;
		overflow-wrap: anywhere;
	}

	.platform-badge {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.125rem 0.5rem;
		border-radius: 9999px;
		font-size: 0.6875rem;
		font-weight: 600;
		color: white;
	}

	.comment-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.8125rem;
		color: var(--color-surface-500);
	}

	.meta-item {
		font-size: 0.8125rem;
	}

	.reply-status {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.375rem 0.625rem;
		border-radius: 0.5rem;
		font-size: 0.75rem;
		font-weight: 500;
	}

	.reply-status--disabled {
		color: var(--color-surface-500);
		background: color-mix(in oklab, var(--color-surface-700) 30%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 30%, transparent);
	}

	/* Comment Body */
	.comment-body {
		margin-bottom: 1rem;
		padding: 0.75rem 1rem;
		background: color-mix(in oklab, var(--color-surface-800) 40%, transparent);
		border-radius: 0.75rem;
		border-left: 3px solid color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
	}

	.comment-body p {
		margin: 0;
		font-size: 0.9375rem;
		line-height: 1.6;
		color: var(--color-surface-200);
		white-space: pre-wrap;
		word-break: break-word;
	}

	/* Linked Post Context */
	.linked-post {
		margin-bottom: 1rem;
	}

	.linked-post-label {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.6875rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--color-surface-500);
		margin-bottom: 0.5rem;
	}

	.linked-post-content {
		display: flex;
		gap: 0.875rem;
		padding: 0.875rem;
		background: color-mix(in oklab, var(--color-surface-800) 30%, transparent);
		border-radius: 0.75rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-700) 40%, transparent);
		transition: background 0.15s ease;
	}

	.linked-post-content:hover {
		background: color-mix(in oklab, var(--color-surface-800) 50%, transparent);
	}

	.linked-post-thumb {
		width: 3.5rem;
		height: 3.5rem;
		border-radius: 0.5rem;
		object-fit: cover;
		flex-shrink: 0;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 30%, transparent);
	}

	.linked-post-details {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
		min-width: 0;
		flex: 1;
	}

	.linked-post-caption {
		margin: 0;
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--color-surface-300);
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		box-orient: vertical;
		overflow: hidden;
	}

	.linked-post-meta {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.meta-badge {
		font-size: 0.6875rem;
		padding: 0.125rem 0.5rem;
		border-radius: 0.25rem;
		background: color-mix(in oklab, var(--color-surface-700) 50%, transparent);
		color: var(--color-surface-400);
	}

	.permalink-link {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		font-size: 0.6875rem;
		color: var(--color-secondary-400);
		transition: color 0.15s ease;
	}

	.permalink-link:hover {
		color: var(--color-secondary-300);
	}

	/* Replies Section */
	.replies-section {
		margin-bottom: 1rem;
	}

	.replies-header {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--color-secondary-400);
		margin-bottom: 0.625rem;
	}

	.replies-list {
		display: flex;
		flex-direction: column;
		gap: 0.625rem;
	}

	.reply-item {
		display: flex;
		gap: 0.75rem;
	}

	.reply-line {
		width: 2px;
		flex-shrink: 0;
		background: var(--reply-line-color);
		border-radius: 1px;
		margin-left: 1rem;
	}

	.reply-content {
		flex: 1;
		min-width: 0;
		padding: 0.75rem;
		background: color-mix(in oklab, var(--color-surface-800) 35%, transparent);
		border-radius: 0.625rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-700) 35%, transparent);
	}

	.reply-text {
		margin: 0 0 0.5rem 0;
		font-size: 0.875rem;
		line-height: 1.5;
		color: var(--color-surface-200);
	}

	.reply-footer {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.reply-status-badge {
		font-size: 0.6875rem;
		font-weight: 600;
		padding: 0.125rem 0.5rem;
		border-radius: 0.25rem;
		border: 1px solid;
		text-transform: capitalize;
	}

	.reply-time {
		font-size: 0.75rem;
		color: var(--color-surface-500);
	}

	/* Reply Composer */
	.reply-composer {
		display: flex;
		gap: 0.75rem;
	}

	.reply-composer-line {
		width: 2px;
		flex-shrink: 0;
		background: linear-gradient(to bottom, var(--reply-line-color), transparent);
		border-radius: 1px;
		margin-left: 1rem;
	}

	.reply-composer-content {
		flex: 1;
		min-width: 0;
	}

	.reply-input-wrapper {
		background: color-mix(in oklab, var(--color-surface-800) 40%, transparent);
		border-radius: 0.75rem;
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 40%, transparent);
		overflow: hidden;
		transition:
			border-color 0.15s ease,
			box-shadow 0.15s ease;
	}

	.reply-input-wrapper:focus-within {
		border-color: color-mix(in oklab, var(--color-secondary-500) 50%, transparent);
		box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-secondary-500) 10%, transparent);
	}

	.reply-input-wrapper:has(.reply-textarea:focus-visible) {
		outline: 2px solid light-dark(var(--color-surface-950), var(--color-primary-500));
		outline-offset: 2px;
	}

	.reply-textarea {
		width: 100%;
		padding: 0.875rem 1rem;
		background: transparent;
		border: none;
		color: var(--color-surface-100);
		font-size: 0.9375rem;
		line-height: 1.5;
		resize: vertical;
		min-height: 4rem;
		outline: none;
	}

	.reply-textarea:focus,
	.reply-textarea:focus-visible {
		outline: none;
		box-shadow: none;
	}

	.reply-textarea::placeholder {
		color: var(--color-surface-500);
	}

	.reply-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.625rem 0.875rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-700) 30%, transparent);
		background: color-mix(in oklab, var(--color-surface-800) 60%, transparent);
	}

	.ai-reply-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.375rem 0.75rem;
		border-radius: 0.5rem;
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-secondary-300);
		background: color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-secondary-500) 25%, transparent);
		transition: all 0.15s ease;
	}

	.ai-reply-btn:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-secondary-500) 25%, transparent);
		box-shadow: 0 0 12px -2px color-mix(in oklab, var(--color-secondary-500) 30%, transparent);
	}

	.ai-reply-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.send-reply-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.5rem 1rem;
		border-radius: 0.625rem;
		font-size: 0.875rem;
		font-weight: 600;
		color: var(--color-surface-950);
		background: linear-gradient(135deg, var(--color-primary-500), var(--color-primary-600));
		transition: all 0.15s ease;
	}

	.send-reply-btn:hover:not(:disabled) {
		transform: translateY(-1px);
		box-shadow: 0 4px 14px -2px color-mix(in oklab, var(--color-primary-500) 50%, transparent);
	}

	.send-reply-btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
		transform: none;
	}

	/* Pagination Footer */
	.comments-pagination-footer {
		display: flex;
		justify-content: center;
		padding-top: 1rem;
		border-top: 1px solid color-mix(in oklab, var(--color-surface-700) 40%, transparent);
	}

	/* Mobile Optimizations */
	@media (max-width: 640px) {
		.comment-card {
			padding: 1rem;
		}

		.comment-header {
			flex-direction: column;
			gap: 0.625rem;
		}

		.reply-status {
			align-self: flex-start;
		}

		.reply-actions {
			flex-wrap: wrap;
		}
	}

	/* ─── Compact AI Settings Panel ─── */
	.ai-settings-panel {
		padding: 0.5rem;
		background: color-mix(in oklab, var(--color-surface-800) 38%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 28%, transparent);
		border-radius: 0.7rem;
	}

	.ai-settings-row {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: 0.5rem;
		padding: 0;
		background: transparent;
		border: none;
	}

	.ai-setting {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
		max-width: 100%;
		flex: 1 1 10.5rem;
	}

	.ai-setting--grow {
		min-width: 0;
		max-width: 100%;
		flex: 1.25 1 11rem;
	}

	.ai-setting--model {
		min-width: 0;
		max-width: 100%;
		width: auto;
		flex: 0 1 auto;
	}

	.ai-setting--switch {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		justify-content: flex-start;
		flex: 0 0 auto;
		width: fit-content;
	}

	.ai-switch {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		min-width: 44px;
		width: fit-content;
		cursor: pointer;
		user-select: none;
	}

	.ai-switch input {
		position: absolute;
		opacity: 0;
		pointer-events: none;
	}

	.ai-switch__track {
		position: relative;
		display: inline-flex;
		align-items: center;
		width: 3rem;
		height: 1.6rem;
		border-radius: 9999px;
		background: color-mix(in oklab, var(--color-surface-700) 58%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 42%, transparent);
		transition: all 0.18s ease;
	}

	.ai-switch__thumb {
		position: absolute;
		left: 0.15rem;
		top: 0.15rem;
		width: 1.3rem;
		height: 1.3rem;
		border-radius: 9999px;
		background: var(--color-surface-100);
		box-shadow: 0 1px 3px rgb(0 0 0 / 0.25);
		transition:
			transform 0.18s ease,
			background 0.18s ease;
	}

	.ai-switch input:checked + .ai-switch__track {
		background: color-mix(in oklab, var(--color-secondary-500) 35%, transparent);
		border-color: color-mix(in oklab, var(--color-secondary-500) 60%, transparent);
	}

	.ai-switch input:checked + .ai-switch__track .ai-switch__thumb {
		transform: translateX(1.35rem);
		background: var(--color-secondary-100);
	}

	.ai-setting__label {
		font-size: 0.625rem;
		font-weight: 600;
		letter-spacing: 0.07em;
		text-transform: uppercase;
		color: var(--color-surface-400);
	}

	.ai-setting__select,
	.ai-select,
	.ai-conditional-field__select {
		width: 100%;
		color: var(--color-surface-100);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 50%, transparent);
		cursor: pointer;
		transition: all 0.15s ease;
		appearance: none;
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='%239ca3af'%3E%3Cpath fill-rule='evenodd' d='M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z' clip-rule='evenodd' /%3E%3C/svg%3E");
		background-repeat: no-repeat;
	}

	.ai-setting__select:hover:not(:disabled),
	.ai-select:hover:not(:disabled),
	.ai-conditional-field__select:hover:not(:disabled) {
		background-color: color-mix(in oklab, var(--color-surface-700) 80%, transparent);
		border-color: color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
	}

	.ai-setting__select:focus,
	.ai-select:focus,
	.ai-conditional-field__select:focus {
		border-color: color-mix(in oklab, var(--color-secondary-500) 60%, transparent);
		box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
	}

	.ai-setting__select:focus:not(:focus-visible),
	.ai-select:focus:not(:focus-visible),
	.ai-conditional-field__select:focus:not(:focus-visible) {
		outline: none;
	}

	.ai-setting__select:focus-visible,
	.ai-select:focus-visible,
	.ai-conditional-field__select:focus-visible {
		outline: 2px solid light-dark(var(--color-surface-950), var(--color-primary-500));
		outline-offset: 2px;
	}

	.ai-setting__select:disabled,
	.ai-select:disabled,
	.ai-conditional-field__select:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.ai-setting__select {
		max-width: 100%;
		min-width: 0;
		min-height: 44px;
		padding: 0.5rem 1.75rem 0.5rem 0.65rem;
		font-size: 0.8125rem;
		line-height: 1.25;
		text-overflow: ellipsis;
		background-color: color-mix(in oklab, var(--color-surface-700) 60%, transparent);
		border-radius: 0.5rem;
		background-position: right 0.5rem center;
		background-size: 0.95rem;
	}

	.ai-setting__select:focus {
		box-shadow: 0 0 0 2px color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
	}

	/* Model Toggle */
	.ai-model-toggle {
		width: fit-content;
		max-width: 100%;
		display: flex;
		flex-wrap: wrap;
		background: color-mix(in oklab, var(--color-surface-700) 60%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 50%, transparent);
		border-radius: 0.5rem;
		overflow: hidden;
	}

	.ai-model-toggle__btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 44px;
		padding: 0.5rem 0.75rem;
		font-size: 0.75rem;
		line-height: 1.2;
		font-weight: 500;
		color: var(--color-surface-400);
		background: transparent;
		border: none;
		cursor: pointer;
		transition: all 0.15s ease;
	}

	.ai-model-toggle__btn:hover:not(:disabled) {
		color: var(--color-surface-200);
		background: color-mix(in oklab, var(--color-surface-600) 40%, transparent);
	}

	.ai-model-toggle__btn--active {
		color: var(--color-surface-100);
		background: color-mix(in oklab, var(--color-secondary-500) 25%, transparent);
	}

	.ai-model-toggle__btn--active:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-secondary-500) 35%, transparent);
	}

	.ai-model-toggle__btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	/* Tone Hint */
	.ai-tone-hint {
		font-size: 0.66rem;
		line-height: 1.3;
		color: color-mix(in oklab, var(--color-surface-400) 90%, white 10%);
		margin-top: 0.25rem;
		padding-left: 0.4rem;
		border-left: 1px solid color-mix(in oklab, var(--color-secondary-500) 16%, transparent);
	}

	/* Conditional Row */
	.ai-conditional-row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		padding: 0.75rem;
		background: color-mix(in oklab, var(--color-surface-800) 40%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 30%, transparent);
		border-radius: 0.75rem;
		margin-top: 0.5rem;
	}

	/* ─── AI Model Chips ─── */
	.ai-model-list {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.ai-model-chip,
	.ai-style-item {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		background: color-mix(in oklab, var(--color-surface-700) 40%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 40%, transparent);
		border-radius: 9999px;
		cursor: pointer;
		transition: all 0.15s ease;
	}

	.ai-model-chip:hover:not(:disabled),
	.ai-style-item:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-surface-700) 60%, transparent);
		border-color: color-mix(in oklab, var(--color-surface-500) 50%, transparent);
	}

	.ai-model-chip--selected,
	.ai-style-item--selected {
		background: color-mix(in oklab, var(--color-secondary-500) 12%, transparent);
		border-color: color-mix(in oklab, var(--color-secondary-500) 60%, transparent);
		color: var(--color-secondary-300);
	}

	.ai-model-chip--selected:hover:not(:disabled),
	.ai-style-item--selected:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-secondary-500) 18%, transparent);
		border-color: color-mix(in oklab, var(--color-secondary-500) 70%, transparent);
	}

	.ai-model-chip:disabled,
	.ai-style-item:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.ai-model-chip {
		padding: 0.5rem 0.875rem;
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-surface-100);
	}

	.ai-model-chip__check {
		width: 0.875rem;
		height: 0.875rem;
		color: var(--color-secondary-400);
		flex-shrink: 0;
	}

	.ai-model-chip__name {
		white-space: nowrap;
	}

	.ai-model-chip__badge {
		font-size: 0.625rem;
		font-weight: 600;
		padding: 0.125rem 0.375rem;
		border-radius: 9999px;
		text-transform: uppercase;
		letter-spacing: 0.02em;
		background: linear-gradient(135deg, var(--color-primary-500), var(--color-secondary-500));
		color: white;
		flex-shrink: 0;
	}

	/* ─── Simple Selects ─── */
	.ai-select {
		padding: 0.625rem 0.875rem;
		font-size: 0.875rem;
		background-color: color-mix(in oklab, var(--color-surface-700) 50%, transparent);
		border-radius: 0.625rem;
		background-position: right 0.75rem center;
		background-size: 1.25rem;
		padding-right: 2.5rem;
	}

	.ai-select:hover:not(:disabled) {
		background-color: color-mix(in oklab, var(--color-surface-700) 70%, transparent);
	}

	.ai-hint {
		font-size: 0.75rem;
		line-height: 1.4;
		color: var(--color-surface-400);
		margin-top: 0.375rem;
	}

	/* ─── AI Style List ─── */
	.ai-style-list {
		display: flex;
		flex-wrap: wrap;
		gap: 0.375rem;
	}

	.ai-style-item {
		padding: 0.5rem 0.75rem;
	}

	.ai-style-item__dot {
		width: 0.625rem;
		height: 0.625rem;
		border-radius: 9999px;
		flex-shrink: 0;
	}

	.ai-style-item__name {
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-surface-100);
		white-space: nowrap;
	}

	.ai-style-item--selected .ai-style-item__name {
		color: var(--color-secondary-200);
	}

	.ai-style-item__check {
		width: 0.875rem;
		height: 0.875rem;
		color: var(--color-secondary-400);
		flex-shrink: 0;
	}

	.ai-style-hint {
		font-size: 0.75rem;
		line-height: 1.4;
		color: var(--color-surface-400);
		margin-top: 0.5rem;
	}

	.ai-tone-trigger {
		width: 100%;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.75rem 1rem;
		background: color-mix(in oklab, var(--color-surface-700) 50%, transparent);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 50%, transparent);
		border-radius: 0.625rem;
		cursor: pointer;
		transition: all 0.2s ease;
	}

	.ai-tone-trigger:hover:not(:disabled) {
		background: color-mix(in oklab, var(--color-surface-700) 70%, transparent);
		border-color: color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
	}

	.ai-tone-trigger:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.ai-tone-trigger__content {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.125rem;
		min-width: 0;
	}

	.ai-tone-trigger__name {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-surface-100);
	}

	.ai-tone-trigger__preview {
		font-size: 0.75rem;
		color: var(--color-surface-400);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		max-width: 100%;
	}

	.ai-tone-trigger__chevron {
		width: 1.25rem;
		height: 1.25rem;
		color: var(--color-surface-400);
		flex-shrink: 0;
		transition: transform 0.2s ease;
	}

	.ai-tone-dropdown {
		position: absolute;
		top: calc(100% + 0.375rem);
		left: 0;
		right: 0;
		background: color-mix(in oklab, var(--color-surface-800) 98%, var(--color-surface-700) 2%);
		border: 1px solid color-mix(in oklab, var(--color-surface-600) 50%, transparent);
		border-radius: 0.75rem;
		box-shadow:
			0 10px 40px -10px color-mix(in oklab, var(--color-surface-950) 90%, transparent),
			0 0 0 1px color-mix(in oklab, var(--color-surface-700) 30%, transparent);
		z-index: 100;
		max-height: 20rem;
		overflow-y: auto;
		opacity: 0;
		visibility: hidden;
		transform: translateY(-0.5rem);
		transition: all 0.2s ease;
	}

	.ai-tone-dropdown--open {
		opacity: 1;
		visibility: visible;
		transform: translateY(0);
	}

	.ai-tone-option {
		width: 100%;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.25rem;
		padding: 0.875rem 1rem;
		background: transparent;
		border: none;
		border-bottom: 1px solid color-mix(in oklab, var(--color-surface-600) 20%, transparent);
		cursor: pointer;
		transition: background 0.15s ease;
		text-align: left;
	}

	.ai-tone-option:last-child {
		border-bottom: none;
	}

	.ai-tone-option:hover {
		background: color-mix(in oklab, var(--color-surface-700) 40%, transparent);
	}

	.ai-tone-option--selected {
		background: color-mix(in oklab, var(--color-secondary-500) 10%, transparent);
	}

	.ai-tone-option--selected:hover {
		background: color-mix(in oklab, var(--color-secondary-500) 15%, transparent);
	}

	.ai-tone-option__header {
		width: 100%;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
	}

	.ai-tone-option__name {
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--color-surface-100);
	}

	.ai-tone-option__check {
		width: 1rem;
		height: 1rem;
		color: var(--color-secondary-400);
	}

	.ai-tone-option__desc {
		font-size: 0.75rem;
		line-height: 1.4;
		color: var(--color-surface-400);
	}

	.ai-tone-option__example {
		font-size: 0.6875rem;
		font-style: italic;
		color: var(--color-surface-500);
		padding-left: 0.5rem;
		border-left: 2px solid color-mix(in oklab, var(--color-secondary-500) 40%, transparent);
	}

	/* ─── Conditional Fields ─── */
	.ai-conditional-field {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.ai-conditional-field__label {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.75rem;
		font-weight: 500;
		color: var(--color-surface-300);
	}

	.ai-conditional-field__icon {
		width: 0.875rem;
		height: 0.875rem;
		color: var(--color-secondary-400);
	}

	.ai-conditional-field__select {
		padding: 0.5rem 0.75rem;
		font-size: 0.8125rem;
		background-color: color-mix(in oklab, var(--color-surface-700) 60%, transparent);
		border-radius: 0.5rem;
		background-position: right 0.625rem center;
		background-size: 1rem;
		padding-right: 2rem;
	}

	.ai-conditional-field__hint {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.6875rem;
		color: var(--color-surface-400);
	}

	.ai-conditional-field__spinner {
		width: 0.875rem;
		height: 0.875rem;
		animation: spin 1s linear infinite;
	}

	/* ─── Mobile Optimizations for AI Config ─── */
	@media (max-width: 640px) {
		.ai-config-panel {
			padding: 0.875rem;
		}

		.ai-model-grid {
			grid-template-columns: 1fr;
		}

		.ai-style-grid {
			grid-template-columns: repeat(2, 1fr);
			max-height: 14rem;
		}

		.ai-tone-dropdown {
			position: fixed;
			inset: auto;
			left: 0.75rem;
			right: 0.75rem;
			top: 50%;
			transform: translateY(-50%);
			max-height: 60vh;
			box-shadow:
				0 25px 50px -12px color-mix(in oklab, var(--color-surface-950) 95%, transparent),
				0 0 0 9999px color-mix(in oklab, var(--color-surface-950) 80%, transparent);
		}

		.ai-tone-dropdown--open {
			transform: translateY(-50%);
		}
	}

	@media (min-width: 641px) and (max-width: 1023px) {
		.ai-style-grid {
			grid-template-columns: repeat(3, 1fr);
		}
	}

	@media (pointer: coarse) {
		.ai-style-select,
		.composer-input,
		.ai-setting__select,
		.ai-select,
		.ai-conditional-field__select {
			min-height: 2.75rem;
			font-size: max(16px, 1rem);
		}

		.composer-textarea,
		.reply-textarea {
			font-size: max(16px, 1rem);
		}

		.social-segmented-btn,
		.social-date-nav-btn,
		.social-slot-add-btn,
		.ai-generated-history__btn {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.social-calendar-post-btn,
		.composer-close-btn,
		.platform-chip,
		.composer-preview-toggle,
		.composer-btn,
		.ai-draft-panel__clear-btn,
		.ai-generated-history__preview,
		.ai-generated-history__icon-btn,
		.ai-model-toggle__btn,
		.pagination-btn,
		.sync-btn,
		.permalink-link,
		.comment-reply-trigger,
		.ai-reply-btn,
		.send-reply-btn {
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.social-upcoming-caption-btn {
			display: flex;
			align-items: center;
			min-width: 2.75rem;
			min-height: 2.75rem;
		}

		.media-thumb__remove {
			top: 0;
			right: 0;
			min-width: 2.75rem;
			min-height: 2.75rem;
		}
	}
	.saved-items-disclosure {
		border: 1px solid light-dark(var(--color-surface-300), var(--color-surface-700));
		background: light-dark(
			var(--color-surface-100),
			color-mix(in oklab, var(--color-surface-900) 75%, transparent)
		);
		overflow: hidden;
	}

	.saved-items-disclosure__summary {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		min-height: 2.75rem;
		padding: 0.75rem 1rem;
		cursor: pointer;
		list-style: none;
		user-select: none;
		transition: background 0.15s;
	}

	.saved-items-disclosure__summary::-webkit-details-marker {
		display: none;
	}

	.saved-items-disclosure__summary:hover {
		background: light-dark(
			var(--color-surface-200),
			color-mix(in oklab, var(--color-surface-800) 65%, transparent)
		);
	}

	.saved-items-disclosure[open] .saved-items-disclosure__summary {
		border-bottom: 1px solid light-dark(var(--color-surface-300), var(--color-surface-700));
	}

	.saved-items-disclosure__title {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.875rem;
		font-weight: 600;
	}

	.saved-items-disclosure__meta {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.75rem;
		color: light-dark(var(--color-surface-700), var(--color-surface-400));
	}

	.saved-items-disclosure__chevron {
		display: inline-flex;
		align-items: center;
		transition: transform 0.15s ease;
	}

	.saved-items-disclosure[open] .saved-items-disclosure__chevron {
		transform: rotate(90deg);
	}
</style>
