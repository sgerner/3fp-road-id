<script>
	import { onMount, tick, untrack } from 'svelte';
	import { fade, fly } from 'svelte/transition';
	import { page } from '$app/state';
	import { getAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import { buildSafetyReportPrompts, normalizeReportTopicLabel } from '#lib/ai/assistantHelpers.js';
	import { focusScrollTarget } from '#lib/client/focusTarget.js';
	import { syncScrollableRegion } from '#lib/client/scrollableRegion.js';
	import ActionSelectForm from '#lib/components/ui/ActionSelectForm.svelte';
	import CopyStatusButton from '#lib/components/ui/CopyStatusButton.svelte';
	import CampaignPlanner from '#lib/components/safety-report/CampaignPlanner.svelte';
	import EncounterLab from '#lib/components/safety-report/EncounterLab.svelte';
	import DesignGallery from '#lib/components/safety-report/DesignGallery.svelte';
	import EvidenceExplorer from '#lib/components/safety-report/EvidenceExplorer.svelte';

	/** @type {Record<string, any>} */
	let { data } = $props();
	/** @type {any} */
	const report = $derived(data.report);
	const modeTabs = [
		{
			id: 'read',
			label: 'Read Report',
			shortLabel: 'Report',
			tabId: 'tab-read',
			panelId: 'panel-read'
		},
		{
			id: 'campaign',
			label: 'Campaign Kit and Templates',
			shortLabel: 'Kit',
			tabId: 'tab-campaign',
			panelId: 'panel-campaign'
		},
		{
			id: 'evidence',
			label: 'Evidence Table',
			shortLabel: 'Evidence',
			tabId: 'tab-evidence',
			panelId: 'panel-evidence'
		}
	];

	/** @type {Record<string, { target: string, pathway?: string }>} */
	const legacyChapter11Pathways = {
		'section-47': { target: 'campaign-planner-title' },
		'section-48': { target: 'pathway-passing', pathway: 'passing' },
		'section-49': { target: 'pathway-passing', pathway: 'passing' },
		'section-50': { target: 'pathway-doors', pathway: 'doors' },
		'section-51': { target: 'pathway-turning', pathway: 'turning' },
		'section-52': { target: 'pathway-visibility', pathway: 'visibility' },
		'section-53': { target: 'pathway-skills', pathway: 'skills' },
		'section-54': { target: 'pathway-stories', pathway: 'stories' },
		'section-55': { target: 'pathway-reach', pathway: 'reach' },
		'section-56': { target: 'evaluation-title' }
	};

	function normalizeMode(raw) {
		if (!raw) return '';
		const value = String(raw).trim().toLowerCase();
		if (value === 'read' || value === 'report' || value === 'read-report') return 'read';
		if (
			value === 'campaign' ||
			value === 'campaign-kit' ||
			value === 'campaign-kit-and-templates' ||
			value === 'templates' ||
			value === 'planner' ||
			value === 'gallery' ||
			value === 'kit'
		) {
			return 'campaign';
		}
		if (
			value === 'evidence' ||
			value === 'evidence-table' ||
			value === 'studies' ||
			value === 'sources'
		) {
			return 'evidence';
		}
		return '';
	}

	let activeMode = $state(
		untrack(
			() =>
				normalizeMode(page.url.searchParams.get('mode') || page.url.searchParams.get('view')) ||
				'read'
		)
	);
	let query = $state('');
	let searchOpen = $state(false);
	/** @type {HTMLInputElement | undefined} */
	let searchInputEl;
	let suppressSearchOpenOnFocus = false;
	let currentChapterTopic = $state('');
	let originChapterId = $state('');
	const activeChapterId = $derived(
		report.sections.find(
			(section) => section.title.replace(/^\d+\.\s*/, '') === currentChapterTopic
		)?.id || ''
	);
	const chapterSelectOptions = $derived(
		report.sections.map((section) => ({
			value: section.id,
			label: section.title
		}))
	);
	let selectedPathway = $state('passing');
	let galleryType = $state('All');
	let galleryTopic = $state('All');
	let evidenceOutcome = $state('All');
	let motionReady = $state(false);
	/** @type {Record<string, { chapter: string, campaign: string }>} */
	const exampleLinks = {
		PASSING: { chapter: 'chapter-4', campaign: '01-give-people-space' },
		DOORS: { chapter: 'chapter-5', campaign: '06-before-the-door' },
		TURNING: { chapter: 'chapter-5', campaign: '07-check-before-you-turn' }
	};
	let exampleIndex = $state(0);
	const activeExample = $derived(report.quickGuide.examples[exampleIndex]);
	const activeExampleLink = $derived(exampleLinks[activeExample?.label] ?? exampleLinks.PASSING);
	const activeExampleTemplate = $derived(
		report.campaignGallery.find(
			(item) => item.campaign === activeExampleLink.campaign && item.kind === 'poster'
		)
	);
	function formatPretestQuestions() {
		return [
			'Show the draft to a few people from your audience. Ask:',
			...report.quickGuide.questions.map((question, index) => `${index + 1}. ${question}`),
			'',
			report.quickGuide.test_tip
		].join('\n');
	}

	async function closeSearchResults({ restoreFocus = true } = {}) {
		searchOpen = false;
		if (!restoreFocus) return;
		suppressSearchOpenOnFocus = true;
		await tick();
		try {
			searchInputEl?.focus();
		} finally {
			suppressSearchOpenOnFocus = false;
		}
	}

	async function clearSearch() {
		query = '';
		searchOpen = false;
		suppressSearchOpenOnFocus = false;
		await tick();
		searchInputEl?.focus();
	}

	/** @param {KeyboardEvent} event */
	function handleSearchKeydown(event) {
		if (event.key !== 'Escape' || !searchOpen || !query.trim()) return;
		event.preventDefault();
		event.stopPropagation();
		void closeSearchResults();
	}
	let isPrinting = $state(false);
	let modeBarHeight = $state(59);
	/** @type {HTMLDivElement | undefined} */
	let modeBarEl;
	/** @type {Record<string, HTMLButtonElement>} */
	let tabButtons = {};
	const assistantContext = getAssistantContext();

	const heroPoster = $derived(
		report.campaignGallery.find((item) => item.id === '01-give-people-space-poster-v9-page-01') ??
			report.campaignGallery[0]
	);

	const activeModeLabel = $derived(
		modeTabs.find((tab) => tab.id === activeMode)?.label ?? 'Read Report'
	);

	const assistantTopic = $derived.by(() => {
		if (activeMode === 'campaign') {
			const path = report.campaignGuide?.paths?.find((item) => item.id === selectedPathway);
			return path?.label ?? '';
		}
		if (activeMode === 'evidence') {
			return evidenceOutcome !== 'All' ? evidenceOutcome : '';
		}
		return currentChapterTopic;
	});

	const topicLabel = $derived(normalizeReportTopicLabel(assistantTopic));
	const reportStarterPrompts = $derived(buildSafetyReportPrompts(topicLabel, activeModeLabel));
	const dispatchTopic = $derived(
		topicLabel || (activeModeLabel && activeModeLabel !== 'Read Report' ? activeModeLabel : '')
	);
	const contextSubtitle = $derived(
		topicLabel
			? `Research review · ${activeModeLabel && activeModeLabel !== 'Read Report' && topicLabel !== activeModeLabel ? `${activeModeLabel} · ` : ''}${topicLabel}`
			: activeModeLabel && activeModeLabel !== 'Read Report'
				? `Research review · ${activeModeLabel} (68 sources)`
				: 'Grounded in Safer Cycling, Better Messages (68 sources)'
	);

	$effect(() => {
		return assistantContext.register(() => ({
			mode: 'safety-report',
			topic: dispatchTopic,
			subtitle: contextSubtitle,
			starterPrompts: reportStarterPrompts,
			report,
			onCitationSelect: (targetId) => {
				void navigateTo(targetId);
			}
		}));
	});

	function rawSectionHtml(section) {
		if (section.id === 'chapter-11') {
			const cutoff = section.html.indexOf('<h3 id="section-47">');
			return cutoff >= 0 ? section.html.slice(0, cutoff) : section.html;
		}
		if (section.id === 'references') {
			return section.html.replaceAll(/id="ref-(R\d+)"/g, 'id="citation-$1"');
		}
		return section.html;
	}

	function sectionPlainText(section) {
		if (section.id !== 'chapter-11') return section.plainText;
		return rawSectionHtml(section)
			.replace(/<[^>]*>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();
	}

	function chapterLinks(section) {
		return [...rawSectionHtml(section).matchAll(/<h3 id="([^"]+)">([\s\S]*?)<\/h3>/g)].map(
			(match) => ({
				id: match[1],
				title: match[2].replace(/<[^>]*>/g, '')
			})
		);
	}

	function chapterHtml(section) {
		return rawSectionHtml(section)
			.replace(new RegExp(`<h2 id="${section.id}">[\\s\\S]*?<\\/h2>`), '')
			.replaceAll('<img ', '<img loading="lazy" decoding="async" ')
			.replace(
				/<table\b[\s\S]*?<\/table>/g,
				(tableMarkup) =>
					`<div class="chapter-table-wrap"><div class="chapter-table-cue" aria-hidden="true">Swipe table →</div><div class="chapter-table-stage"><div class="chapter-table-scroll">${tableMarkup}</div><div class="chapter-table-fade" aria-hidden="true"></div></div></div>`
			);
	}

	function chapterParts(section) {
		const html = chapterHtml(section);
		const index = html.indexOf('<h3');
		return index >= 0 ? [html.slice(0, index), html.slice(index)] : [html, ''];
	}

	const groupedSearchSets = $derived.by(() => {
		const seen = new Set();
		const sets = [];
		for (const item of report.campaignGallery ?? []) {
			const key = item.assetId || item.id;
			if (seen.has(key)) continue;
			seen.add(key);
			const title = (item.title || key).replace(/\s*\(page \d+\)$/i, '');
			sets.push({
				id: `asset-${key}`,
				title,
				kind: 'Template set',
				viewLabel: 'Campaign Kit and Templates',
				text: `${title} ${item.kind} ${item.campaign} ${item.alt || ''}`,
				target: `asset-${key}`
			});
		}
		return sets;
	});
	const searchEntries = $derived([
		...report.sections
			.filter((section) => section.id !== 'references')
			.map((section) => ({
				id: section.id,
				title: section.title.replace(/^\d+\.\s*/, ''),
				kind: 'Chapter',
				viewLabel: 'Read Report',
				text: sectionPlainText(section),
				target: section.id
			})),
		...(report.campaignGuide?.paths ?? []).map((path) => ({
			id: `pathway-${path.id}`,
			title: `${path.label} · Campaign pathway`,
			kind: 'Campaign pathway',
			viewLabel: 'Campaign Kit and Templates',
			text: `${path.label} ${path.action} ${path.why} ${path.example} ${path.support} ${path.check}`,
			target: `pathway-${path.id}`
		})),
		...groupedSearchSets,
		...report.sources.map((source) => ({
			id: source.record,
			title: `${source.record} · ${source.title}`,
			kind: 'Study / guidance',
			viewLabel: 'Evidence Table',
			text: `${source.authors} ${source.year} ${source.design} ${source.endpoint} ${source.finding} ${source.limits}`,
			target: `ref-${source.record}`
		})),
		...report.figures.map((figure) => ({
			id: figure.id,
			title: figure.title,
			kind: figure.kind === 'print' ? 'Print example' : 'Visual explanation',
			viewLabel: 'Read Report',
			text: `${figure.alt} ${figure.caption} ${figure.topic}`,
			target: figure.id
		}))
	]);
	const results = $derived.by(() => {
		const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
		if (!terms.length) return [];
		return searchEntries
			.map((item) => {
				const title = item.title.toLowerCase();
				const body = item.text.toLowerCase();
				const score = terms.reduce(
					(sum, term) => sum + (title.includes(term) ? 8 : body.includes(term) ? 1 : 0),
					0
				);
				const first =
					terms
						.map((term) => body.indexOf(term))
						.filter((index) => index >= 0)
						.sort((a, b) => a - b)[0] ?? 0;
				const start = Math.max(0, first - 65);
				const excerpt = `${start ? '…' : ''}${item.text.slice(start, start + 200)}${item.text.length > start + 200 ? '…' : ''}`;
				return { ...item, score, excerpt };
			})
			.filter((item) => item.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 12);
	});
	const searchStatusMessage = $derived(
		searchOpen && query.trim()
			? results.length
				? `${results.length} matching ${results.length === 1 ? 'result' : 'results'}${results.length === 12 ? ' · closest matches' : ''}`
				: 'No matches. Try a shorter phrase or a source ID like R42.'
			: ''
	);

	function syncUrl(mode, hashId = '', { push = true } = {}) {
		if (typeof window === 'undefined') return;
		const url = new URL(window.location.href);
		url.searchParams.set('mode', mode);
		url.searchParams.delete('view');
		url.hash = hashId ? `#${hashId}` : '';
		const nextHref = `${url.pathname}${url.search}${url.hash}`;
		const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
		if (nextHref === currentHref) return;
		if (push) {
			window.history.pushState(window.history.state, '', nextHref);
		} else {
			window.history.replaceState(window.history.state, '', nextHref);
		}
	}

	/**
	 * @param {string} rawId
	 * @returns {string}
	 */
	function resolveChapterSectionId(rawId) {
		const cleanId = String(rawId || '')
			.trim()
			.replace(/^#/, '');
		if (!cleanId) return '';
		const directSection = report.sections.find(
			(section) => section.id === cleanId && section.id !== 'references'
		);
		if (directSection) return directSection.id;
		if (typeof document !== 'undefined') {
			const el = document.getElementById(cleanId);
			const chapterDetails = el?.closest('.report-reading > details[id]');
			if (chapterDetails?.id && chapterDetails.id !== 'references') {
				return chapterDetails.id;
			}
		}
		return '';
	}

	/**
	 * @param {string} rawId
	 * @returns {{ mode: string, targetId: string, pathway?: string, resetGallery?: boolean, resetEvidence?: boolean } | null}
	 */
	function resolveTarget(rawId) {
		const id = rawId.trim().replace(/^#/, '');
		if (!id) return null;

		if (id === 'main-content') {
			return { mode: activeMode, targetId: id };
		}

		if (id in legacyChapter11Pathways) {
			const mapped = legacyChapter11Pathways[id];
			return {
				mode: 'campaign',
				targetId: mapped.target,
				pathway: mapped.pathway
			};
		}

		if (/^ref-R\d+$/i.test(id)) {
			const normalizedRecord = `ref-${id.slice(4).toUpperCase()}`;
			return { mode: 'evidence', targetId: normalizedRecord, resetEvidence: true };
		}

		if (id === 'evidence' || id === 'panel-evidence' || id === 'r42-chart') {
			return {
				mode: 'evidence',
				targetId: id === 'evidence' ? 'panel-evidence' : id
			};
		}

		if (id.startsWith('pathway-')) {
			return {
				mode: 'campaign',
				targetId: id,
				pathway: id.slice('pathway-'.length)
			};
		}

		if (id.startsWith('asset-')) {
			return {
				mode: 'campaign',
				targetId: id,
				resetGallery: true
			};
		}

		if (
			id === 'campaign' ||
			id === 'campaign-planner' ||
			id === 'campaign-planner-title' ||
			id === 'panel-campaign' ||
			id === 'evaluation-title'
		) {
			return {
				mode: 'campaign',
				targetId:
					id === 'campaign' || id === 'panel-campaign'
						? 'panel-campaign'
						: id === 'campaign-planner'
							? 'campaign-planner-title'
							: id
			};
		}

		if (id === 'gallery' || id === 'campaign-gallery') {
			return { mode: 'campaign', targetId: 'campaign-gallery' };
		}

		if (typeof document !== 'undefined') {
			const existing = document.getElementById(id);
			if (existing?.closest('#panel-campaign')) return { mode: 'campaign', targetId: id };
			if (existing?.closest('#panel-evidence')) return { mode: 'evidence', targetId: id };
		}

		return { mode: 'read', targetId: id };
	}

	function scrollActiveTabIntoView(modeId = activeMode) {
		const tab = tabButtons[modeId];
		if (!modeBarEl || !tab) return;
		if (modeBarEl.scrollWidth > modeBarEl.clientWidth) {
			const targetLeft = tab.offsetLeft - (modeBarEl.clientWidth - tab.offsetWidth) / 2;
			modeBarEl.scrollTo({ left: Math.max(0, targetLeft), behavior: 'instant' });
		}
	}

	async function reveal(
		rawId,
		{ scroll = true, focus = true, updateUrl = false, pushHistory = true } = {}
	) {
		const resolved = resolveTarget(rawId);
		if (!resolved) return;

		if (activeMode === 'read' && resolved.mode !== 'read' && typeof window !== 'undefined') {
			const hashChapterId = resolveChapterSectionId(window.location.hash);
			if (hashChapterId) {
				originChapterId = hashChapterId;
			}
		}

		if (resolved.pathway) selectedPathway = resolved.pathway;
		if (resolved.resetGallery) {
			galleryType = 'All';
			galleryTopic = 'All';
		}
		if (resolved.resetEvidence) {
			evidenceOutcome = 'All';
		}
		if (activeMode !== resolved.mode) {
			activeMode = resolved.mode;
		}
		if (updateUrl) {
			syncUrl(resolved.mode, resolved.targetId, { push: pushHistory });
		}

		await tick();
		scrollActiveTabIntoView(activeMode);

		const target = document.getElementById(resolved.targetId);
		if (!target) return;

		if (resolved.mode === 'read') {
			const targetChapterId = resolveChapterSectionId(resolved.targetId);
			if (targetChapterId) {
				originChapterId = targetChapterId;
				const targetSection = report.sections.find((section) => section.id === targetChapterId);
				if (targetSection) {
					currentChapterTopic = targetSection.title.replace(/^\d+\.\s*/, '');
				}
			}
		}

		focusScrollTarget(target, { scroll, focus });
	}

	async function navigateTo(id) {
		if (!id) return;
		searchOpen = false;
		await reveal(id, { scroll: true, focus: true, updateUrl: true, pushHistory: true });
	}

	/**
	 * @param {string} modeId
	 * @param {boolean | { focusTab?: boolean; focusPanel?: boolean }} [focusOption]
	 */
	async function selectMode(modeId, focusOption = false) {
		if (!modeId) return;
		const focusTab =
			typeof focusOption === 'boolean' ? focusOption : Boolean(focusOption?.focusTab);
		const focusPanel = typeof focusOption === 'object' && Boolean(focusOption?.focusPanel);
		searchOpen = false;
		const barRect = modeBarEl?.getBoundingClientRect();
		const stickyTop = modeBarEl ? parseFloat(getComputedStyle(modeBarEl).top) || 0 : 73;
		const wasScrolledPastHeader = barRect ? barRect.top <= stickyTop + 5 : false;
		activeMode = modeId;
		syncUrl(modeId, '', { push: true });
		await tick();
		scrollActiveTabIntoView(modeId);
		const targetPanel = document.getElementById(`panel-${modeId}`);
		if (focusTab) {
			tabButtons[modeId]?.focus({ preventScroll: wasScrolledPastHeader });
		} else if (focusPanel) {
			targetPanel?.focus({ preventScroll: wasScrolledPastHeader });
		}
		if (wasScrolledPastHeader) {
			targetPanel?.scrollIntoView({
				behavior: 'instant',
				block: 'start'
			});
		}
	}

	function handleTabKeydown(event, index) {
		const count = modeTabs.length;
		let nextIndex = -1;
		if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
		else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
		else if (event.key === 'Home') nextIndex = 0;
		else if (event.key === 'End') nextIndex = count - 1;
		if (nextIndex >= 0) {
			event.preventDefault();
			selectMode(modeTabs[nextIndex].id, true);
		}
	}

	async function syncFromLocation() {
		if (typeof window === 'undefined') return;
		const params = new URLSearchParams(window.location.search);
		const modeFromQuery = normalizeMode(params.get('mode') || params.get('view'));
		const rawHash = window.location.hash ? window.location.hash.slice(1) : '';
		if (rawHash) {
			try {
				const decoded = decodeURIComponent(rawHash);
				const cleanHash = decoded.trim().replace(/^#/, '');
				if (modeFromQuery && cleanHash === 'main-content') {
					activeMode = modeFromQuery;
				}
				await reveal(decoded, { scroll: true, focus: true, updateUrl: false });
				return;
			} catch {
				/* Ignore malformed hash fragments. */
			}
		}
		const nextMode = modeFromQuery || 'read';
		if (nextMode !== activeMode) {
			activeMode = nextMode;
		}
		await tick();
		scrollActiveTabIntoView(activeMode);
	}

	function handleContainerClick(event) {
		if (event.defaultPrevented || event.button !== 0) return;
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		const target = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
		if (!target) return;
		const href = target.getAttribute('href');
		if (!href || href === '#') return;
		event.preventDefault();

		const destinationId = href.slice(1);
		const sourceChapter = target.closest('.report-reading > details[id]');
		if (sourceChapter?.id && sourceChapter.id !== 'references') {
			originChapterId = sourceChapter.id;
			const resolved = resolveTarget(destinationId);
			if (
				activeMode === 'read' &&
				resolved &&
				resolved.mode !== 'read' &&
				typeof window !== 'undefined' &&
				!window.location.hash
			) {
				syncUrl('read', sourceChapter.id, { push: false });
			}
		}

		navigateTo(destinationId);
	}

	function openChapters(open) {
		document.querySelectorAll('.report-reading > details').forEach((el) => {
			if (el instanceof HTMLDetailsElement) el.open = open;
		});
	}

	function askReport(question) {
		const trimmed = typeof question === 'string' ? question.trim().slice(0, 1200) : '';
		const triggerEl =
			typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		assistantContext.open({
			mode: 'page',
			prompt: trimmed,
			submit: Boolean(trimmed),
			topic: dispatchTopic,
			triggerEl
		});
	}

	onMount(() => {
		syncFromLocation();

		const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
		motionReady = !reduceMotion;

		/** @type {Set<string> | null} */
		let savedOpenIds = null;
		const enterPrint = () => {
			isPrinting = true;
			const detailsList = [...document.querySelectorAll('.report-reading > details')];
			if (!savedOpenIds) {
				savedOpenIds = new Set(
					detailsList.filter((el) => el instanceof HTMLDetailsElement && el.open).map((el) => el.id)
				);
			}
			for (const el of detailsList) {
				if (el instanceof HTMLDetailsElement) el.open = true;
			}
		};
		const exitPrint = () => {
			isPrinting = false;
			if (!savedOpenIds) return;
			for (const el of document.querySelectorAll('.report-reading > details')) {
				if (el instanceof HTMLDetailsElement) {
					el.open = savedOpenIds.has(el.id);
				}
			}
			savedOpenIds = null;
		};

		const printMedia = matchMedia('print');
		const handlePrintMedia = (event) => {
			if (event.matches) enterPrint();
			else exitPrint();
		};
		if (printMedia.matches) enterPrint();
		printMedia.addEventListener('change', handlePrintMedia);
		window.addEventListener('beforeprint', enterPrint);
		window.addEventListener('afterprint', exitPrint);

		let frame = 0;
		const updateActiveChapter = () => {
			frame = 0;
			if (activeMode !== 'read') return;
			let matched = '';
			for (const section of report.sections) {
				const element = document.getElementById(section.id);
				if (element instanceof HTMLDetailsElement && element.open) {
					const rect = element.getBoundingClientRect();
					if (rect.top <= 220 && rect.bottom > 220) {
						matched = section.title.replace(/^\d+\.\s*/, '');
					}
				}
			}
			currentChapterTopic = matched;
		};
		const queueActiveChapter = () => {
			if (!frame) frame = requestAnimationFrame(updateActiveChapter);
		};
		window.addEventListener('scroll', queueActiveChapter, { passive: true });
		window.addEventListener('resize', queueActiveChapter);
		queueActiveChapter();

		/** @param {HTMLElement} wrap */
		const getChapterTableLabel = (wrap) => {
			const details = wrap.closest('details');
			const chapterTitle =
				details?.querySelector(':scope > summary h3')?.textContent?.replace(/\s+/g, ' ').trim() ||
				'';
			const siblingWraps = details
				? [...details.querySelectorAll('.chapter-table-wrap')].filter(
						(el) => el instanceof HTMLElement
					)
				: [wrap];
			const tableIndex = siblingWraps.indexOf(wrap);
			if (chapterTitle) {
				return siblingWraps.length > 1 && tableIndex >= 0
					? `Scrollable table ${tableIndex + 1}: ${chapterTitle}`
					: `Scrollable table: ${chapterTitle}`;
			}
			return siblingWraps.length > 1 && tableIndex >= 0
				? `Scrollable table ${tableIndex + 1}`
				: 'Scrollable table';
		};

		/** @param {HTMLElement} wrap */
		const syncChapterTableWrap = (wrap) => {
			const scrollEl = wrap.querySelector('.chapter-table-scroll');
			if (!(scrollEl instanceof HTMLElement)) return;
			const state = syncScrollableRegion(scrollEl, { label: getChapterTableLabel(wrap) });
			wrap.classList.toggle('is-overflowing', state.isOverflowing);
			wrap.classList.toggle('is-scrolled-end', state.atEnd);
		};
		const tableWraps = [...document.querySelectorAll('.report-reading .chapter-table-wrap')].filter(
			(el) => el instanceof HTMLElement
		);
		const syncAllChapterTables = () => {
			for (const wrap of tableWraps) syncChapterTableWrap(wrap);
		};
		/** @type {Array<() => void>} */
		const tableCleanups = [];
		const tableObserver =
			typeof ResizeObserver !== 'undefined'
				? new ResizeObserver((entries) => {
						for (const entry of entries) {
							const wrap = entry.target.closest('.chapter-table-wrap');
							if (wrap instanceof HTMLElement) syncChapterTableWrap(wrap);
						}
					})
				: null;
		for (const wrap of tableWraps) {
			const scrollEl = wrap.querySelector('.chapter-table-scroll');
			if (!(scrollEl instanceof HTMLElement)) continue;
			const onScroll = () => syncChapterTableWrap(wrap);
			scrollEl.addEventListener('scroll', onScroll, { passive: true });
			tableCleanups.push(() => scrollEl.removeEventListener('scroll', onScroll));
			tableObserver?.observe(scrollEl);
			const tableEl = scrollEl.querySelector('table');
			if (tableEl) tableObserver?.observe(tableEl);
		}
		const chapterDetails = [...document.querySelectorAll('.report-reading > details')].filter(
			(el) => el instanceof HTMLDetailsElement
		);
		for (const details of chapterDetails) {
			details.addEventListener('toggle', syncAllChapterTables);
			tableCleanups.push(() => details.removeEventListener('toggle', syncAllChapterTables));
		}
		window.addEventListener('resize', syncAllChapterTables);
		syncAllChapterTables();

		return () => {
			printMedia.removeEventListener('change', handlePrintMedia);
			window.removeEventListener('beforeprint', enterPrint);
			window.removeEventListener('afterprint', exitPrint);
			window.removeEventListener('scroll', queueActiveChapter);
			window.removeEventListener('resize', queueActiveChapter);
			window.removeEventListener('resize', syncAllChapterTables);
			tableObserver?.disconnect();
			for (const cleanup of tableCleanups) cleanup();
			cancelAnimationFrame(frame);
		};
	});
</script>

<svelte:window onhashchange={syncFromLocation} onpopstate={syncFromLocation} />
<svelte:head>
	<title>Safer Cycling, Better Messages · Interactive research · 3 Feet Please</title>
	<meta
		name="description"
		content="Build a cycling safety campaign with clear actions and real support. Explore 68 sources, interactive road scenes, design galleries, practical tools and the complete research review."
	/>
	<link rel="canonical" href="https://3fp.org/learn/safer-cycling-better-messages" />
	<meta property="og:title" content="Safer Cycling, Better Messages" />
	<meta
		property="og:description"
		content="The research, the examples, and the tools to make your next campaign more useful."
	/>
	<meta property="og:type" content="article" />
	<meta property="og:url" content="https://3fp.org/learn/safer-cycling-better-messages" />
	{#if heroPoster}<meta property="og:image" content={`https://3fp.org${heroPoster.src}`} />{/if}
</svelte:head>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="report-page"
	style:--mode-bar-height={`${modeBarHeight}px`}
	onclick={handleContainerClick}
>
	<a class="skip-report" href={`#panel-${activeMode}`}>Skip to active workspace</a>

	<header class="report-header" class:motion-ready={motionReady}>
		<div class="download-bar">
			<a href="/learn" class="back-link">← Learn library</a>
			<div class="download-links" role="group" aria-label="Download the report">
				<a href={report.meta.quickPdfUrl} target="_blank" rel="noopener noreferrer"
					>One-page quick guide <span>PDF ↗</span></a
				>
				<a href={report.meta.fullPdfUrl} target="_blank" rel="noopener noreferrer"
					>Full research report <span>PDF ↗</span></a
				>
			</div>
		</div>

		<div class="report-hero">
			<div class="hero-copy">
				<p class="kicker"><span></span> 3 FEET PLEASE / OPEN RESEARCH</p>
				<h1>Safer cycling.<br /><em>Better messages.</em></h1>
				<p class="hero-deck">Build a campaign with clear actions and practical help.</p>
				<p class="hero-description">
					This review brings together 68 studies on safety messages, riding education, and practical
					support. Switch between the full report, the campaign kit and templates, and the evidence
					register below.
				</p>
				<div class="hero-meta">
					<span class="edition">
						Evidence reviewed through 28 October 2026 <span>•</span> Public edition 4.4
						<span>•</span> Updated 1 November 2026
					</span>
				</div>
			</div>

			<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
			<div
				class="report-search"
				role="search"
				aria-label="Search the safety report"
				onkeydown={handleSearchKeydown}
			>
				<label for="report-search">Search chapters, templates, and all 68 studies</label>
				<div class="search-line">
					<span aria-hidden="true">⌕</span>
					<input
						id="report-search"
						type="search"
						bind:this={searchInputEl}
						bind:value={query}
						oninput={() => (searchOpen = true)}
						onfocus={() => {
							if (suppressSearchOpenOnFocus) {
								suppressSearchOpenOnFocus = false;
								return;
							}
							if (query.trim()) searchOpen = true;
						}}
						placeholder="Try “passing”, “dooring”, “R42”, or “lights”"
						aria-describedby="search-hint"
					/>
					{#if query}
						<button type="button" onclick={() => void clearSearch()}>Clear</button>
					{/if}
				</div>
				<p id="search-hint">
					Matches open the containing workspace automatically and jump straight to the chapter,
					template set, or study record.
				</p>
				<div class="search-chips" role="group" aria-label="Suggested searches">
					{#each ['Passing', 'Before the door', 'R42', 'Evaluation'] as term (term)}
						<button
							type="button"
							onclick={() => {
								query = term;
								searchOpen = true;
							}}>{term} ↗</button
						>
					{/each}
				</div>

				<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
					{searchStatusMessage}
				</p>

				{#if searchOpen && query.trim()}
					<div class="search-results">
						<div class="search-results-bar">
							<p>{searchStatusMessage}</p>
							<button type="button" onclick={() => void closeSearchResults()}>Hide results</button>
						</div>
						{#each results as result (result.id)}
							<button
								type="button"
								class="search-hit"
								onclick={() => navigateTo(result.target)}
								in:fly={{ y: motionReady ? 6 : 0, duration: motionReady ? 140 : 0 }}
								out:fade={{ duration: motionReady ? 90 : 0 }}
							>
								<span class="hit-meta">
									<strong>{result.kind}</strong>
									<small>{result.viewLabel}</small>
								</span>
								<span class="hit-body">
									<strong>{result.title}</strong>
									<small class="search-excerpt">{result.excerpt}</small>
								</span>
								<b aria-hidden="true">↗</b>
							</button>
						{/each}
					</div>
				{/if}
			</div>
		</div>
	</header>

	<div
		class="mode-bar"
		bind:this={modeBarEl}
		bind:offsetHeight={modeBarHeight}
		role="tablist"
		aria-label="Safety report views"
	>
		{#each modeTabs as tab, index (tab.id)}
			<button
				type="button"
				role="tab"
				id={tab.tabId}
				bind:this={tabButtons[tab.id]}
				class="mode-tab"
				class:active={activeMode === tab.id}
				aria-selected={activeMode === tab.id}
				aria-controls={tab.panelId}
				tabindex={activeMode === tab.id ? 0 : -1}
				onclick={() => selectMode(tab.id)}
				onkeydown={(event) => handleTabKeydown(event, index)}
			>
				<span class="mode-index" aria-hidden="true">0{index + 1}</span>
				<span class="mode-label-full">{tab.label}</span>
				<span class="mode-label-short">{tab.shortLabel}</span>
			</button>
		{/each}
	</div>

	<div
		id="panel-read"
		class="mode-panel read-workspace"
		role="tabpanel"
		aria-labelledby="tab-read"
		tabindex={-1}
		hidden={!isPrinting && activeMode !== 'read'}
	>
		<section id="start" class="start-section section-pad">
			<p class="first-principle"><strong>First principle.</strong> {report.quickGuide.banner}</p>
			<div class="takeaways-intro">
				<p class="kicker"><span></span> THE RESEARCH / PUT IT TO WORK</p>
				<h2>Make a safety message<br /><em>people can use.</em></h2>
				<p>
					For community advocates, local groups, and anyone making a safety campaign: give people
					one clear action and a practical way to take it. Start with these seven decisions from the
					one-page guide.
				</p>
			</div>

			<ol class="quick-takeaways" aria-label="Seven decisions for a useful safety campaign">
				{#each report.quickGuide.steps as step (step.number)}
					<li>
						<span class="takeaway-number" aria-hidden="true"
							>{String(step.number).padStart(2, '0')}</span
						>
						<div>
							<h3>{step.title}</h3>
							<p>{step.body}</p>
						</div>
					</li>
				{/each}
			</ol>

			<div class="takeaway-example">
				<div>
					<div class="example-tabs" role="group" aria-label="Choose an example message">
						{#each report.quickGuide.examples as example, i (example.label)}
							<button
								type="button"
								aria-pressed={exampleIndex === i}
								onclick={() => (exampleIndex = i)}>{example.label}</button
							>
						{/each}
					</div>
					<blockquote aria-live="polite">“{activeExample.text}”</blockquote>
					<p>
						One situation, one action, one moment. Show the safe behavior, not the crash, and ask a
						few drivers to explain it back before you print a large batch.
					</p>
					<div class="takeaway-actions">
						<a class="primary-link" href={`#${activeExampleLink.chapter}`}
							>Explore this road encounter <span aria-hidden="true">↓</span></a
						>
						{#if activeExampleTemplate?.canvaTemplateUrl}
							<a
								class="secondary-mode-link"
								href={activeExampleTemplate.canvaTemplateUrl}
								target="_blank"
								rel="noopener noreferrer">Customize the matching poster in Canva ↗</a
							>
						{/if}
						<button
							type="button"
							class="secondary-mode-link"
							onclick={() => selectMode('campaign', { focusPanel: true })}
						>
							Open Campaign Kit and Templates →
						</button>
					</div>
				</div>
				{#if activeExampleTemplate}
					<img
						class="example-poster"
						src={activeExampleTemplate.src}
						alt={activeExampleTemplate.alt}
						loading="lazy"
						decoding="async"
					/>
				{/if}
			</div>
			<div class="pretest">
				<div>
					<p class="kicker">BEFORE YOU PRINT / A 15-MINUTE TEST</p>
					<h3>Show your draft to five people. Ask:</h3>
					<ol>
						{#each report.quickGuide.questions as question (question)}<li>{question}</li>{/each}
					</ol>
					<p>{report.quickGuide.test_tip}</p>
				</div>
				<div class="pretest-actions">
					<CopyStatusButton
						value={formatPretestQuestions}
						class="primary-link"
						label="Copy these questions"
						copiedLabel="Copied ✓"
						errorLabel="Copy failed"
						showIcon={false}
						successMessage="Pre-test questions copied to clipboard."
						errorMessage="Unable to copy pre-test questions to clipboard."
					/>
					<a
						class="secondary-mode-link"
						href={report.meta.quickPdfUrl}
						target="_blank"
						rel="noopener noreferrer">Keep the one-page guide · PDF ↗</a
					>
				</div>
			</div>
		</section>

		<section id="read" class="reading-section section-pad">
			<div class="section-heading">
				<div>
					<p class="kicker"><span></span> THE COMPLETE REVIEW</p>
					<h2>Go as deep<br /><em>as you need.</em></h2>
				</div>
				<p>
					Every chapter, study citation, road encounter lab, and visual explanation from the report.
					Open a chapter to follow the reasoning behind a campaign choice.
				</p>
			</div>

			<div class="reading-toolbar" role="region" aria-label="Chapter controls">
				<ActionSelectForm
					id="safety-report-chapter-jump"
					class="chapter-jump"
					labelClass="chapter-jump-label"
					selectClass="chapter-jump-select"
					buttonClass="chapter-jump-submit"
					label="Chapter"
					srLabelSuffix=", jump to a report chapter"
					placeholder="Choose a chapter"
					submitLabel="Go"
					options={chapterSelectOptions}
					value={activeChapterId}
					onSubmit={(chapterId) => navigateTo(chapterId)}
				/>
				<button type="button" onclick={() => openChapters(true)}>Open all chapters +</button>
				<button type="button" onclick={() => openChapters(false)}>Close all −</button>
				<a href={report.meta.fullPdfUrl} target="_blank" rel="noopener noreferrer"
					>Take the full PDF ↗</a
				>
			</div>

			<div class="report-reading">
				{#each report.sections as section (section.id)}
					<details id={section.id} open={section.id === 'executive-findings'}>
						<summary>
							<span class="chapter-number">
								{section.number
									? String(section.number).padStart(2, '0')
									: section.id === 'references'
										? 'REF'
										: 'READ'}
							</span>
							<h3>{section.title.replace(/^\d+\.\s*/, '')}</h3>
							<span class="expand-icon" aria-hidden="true">+</span>
						</summary>

						{#if chapterLinks(section).length}
							<nav class="chapter-links" aria-label={`In ${section.title}`}>
								<span>In this chapter</span>
								{#each chapterLinks(section) as link (link.id)}
									<a href={`#${link.id}`}>{link.title}</a>
								{/each}
							</nav>
						{/if}

						<div class="chapter-copy">
							{@html ['chapter-4', 'chapter-5'].includes(section.id)
								? chapterParts(section)[0]
								: chapterHtml(section)}
						</div>

						{#if section.id === 'chapter-4' || section.id === 'chapter-5'}
							<div class="chapter-interactive">
								<EncounterLab
									instanceId={section.id}
									contextLabel={section.title
										.replace(/^\d+\.\s*/, '')
										.split(':')[0]
										.trim()}
									initialMode={section.id === 'chapter-5' ? 'door' : 'passing'}
									onAsk={askReport}
								/>
							</div>
							<div class="chapter-copy">{@html chapterParts(section)[1]}</div>
						{/if}

						{#if section.id === 'chapter-11'}
							<div class="chapter-kit-callout">
								<div>
									<p class="kicker">NEXT STEP · CAMPAIGN PACKAGES, PATHWAYS & TEMPLATES</p>
									<h4>Turn your creative brief into a ready-to-adapt campaign kit.</h4>
									<p>
										Choose from three connected packages, seven action pathways, downloadable design
										sets, and the evaluation recording sheet in the Campaign Kit and Templates
										workspace.
									</p>
								</div>
								<button
									type="button"
									class="primary-link"
									onclick={() => navigateTo('campaign-planner-title')}
								>
									Open Campaign Kit and Templates <span aria-hidden="true">→</span>
								</button>
							</div>
						{/if}
					</details>
				{/each}
			</div>
		</section>
	</div>

	<div
		id="panel-campaign"
		class="mode-panel campaign-workspace"
		role="tabpanel"
		aria-labelledby="tab-campaign"
		tabindex={-1}
		hidden={activeMode !== 'campaign'}
	>
		<section id="campaign-planner" class="section-pad planner-section">
			<CampaignPlanner
				{report}
				bind:activePath={selectedPathway}
				onNavigate={navigateTo}
				onAsk={askReport}
			/>
		</section>
		<section id="campaign-gallery" class="section-pad gallery-section">
			<DesignGallery
				{report}
				bind:type={galleryType}
				bind:topic={galleryTopic}
				active={activeMode === 'campaign'}
				onAsk={askReport}
			/>
		</section>
	</div>

	<div
		id="panel-evidence"
		class="mode-panel evidence-workspace"
		role="tabpanel"
		aria-labelledby="tab-evidence"
		tabindex={-1}
		hidden={activeMode !== 'evidence'}
	>
		<section id="evidence-register" class="section-pad evidence-section">
			<EvidenceExplorer
				{report}
				bind:outcome={evidenceOutcome}
				{originChapterId}
				onNavigate={navigateTo}
			/>
		</section>
	</div>

	<footer class="report-footer">
		<img src="/logos/3FeetPlease_WhiteOutline.png" alt="3 Feet Please" width="64" height="64" />
		<div>
			<p>Research made useful.</p>
			<span>
				Published by 3 Feet Please. Human research design, synthesis and editing by the 3FP data
				team, with AI assistance.
			</span>
		</div>
		<a href="/learn">Back to Learn ↗</a>
	</footer>
</div>

<style>
	:global(main:has(> .report-page)) {
		overflow-x: clip;
		overflow-y: visible;
	}

	.report-page h2,
	.report-page h3,
	.report-page h4 {
		color: var(--ink) !important;
	}

	.report-page {
		--report-paper: light-dark(var(--color-surface-50), var(--color-surface-950));
		--report-soft: light-dark(
			color-mix(in srgb, var(--color-secondary-50) 24%, var(--color-surface-50)),
			var(--color-surface-900)
		);
		--report-border: light-dark(var(--color-secondary-400), var(--color-surface-400));
		--purple: light-dark(var(--color-secondary-700), var(--color-secondary-200));
		--pink: light-dark(var(--color-tertiary-700), var(--color-tertiary-300));
		--lemon: var(--color-primary-500);
		--ink: light-dark(var(--color-secondary-950), var(--color-surface-50));
		--cream: var(--report-soft);
		--muted: light-dark(var(--color-surface-700), var(--color-surface-200));
		--line: light-dark(var(--color-secondary-200), var(--color-surface-700));
		--report-sticky-offset: calc(var(--app-header-height, 73px) + var(--mode-bar-height, 59px));
		--report-scroll-margin: calc(var(--report-sticky-offset) + 12px);
		margin: -1rem;
		background: var(--report-paper);
		color: var(--ink);
		font-family: Arial, Helvetica, sans-serif;
		overflow-wrap: anywhere;
	}

	.report-page :global(input),
	.report-page :global(select),
	.report-page :global(textarea) {
		border-color: var(--report-border);
		border-radius: 0;
	}

	.report-page :global(h4),
	.report-page :global(h5) {
		color: var(--ink) !important;
	}

	.report-page h1,
	.report-page h2,
	.report-page h3 {
		font-family: 'Space Grotesk', Arial, sans-serif;
		color: var(--ink);
		margin: 0;
		letter-spacing: -0.035em;
		font-weight: 800;
	}

	.report-page p {
		margin: 0;
	}

	.report-page a {
		text-decoration: none;
	}

	.report-page button,
	.report-page input {
		font: inherit;
	}

	.report-page em {
		font-style: normal;
		color: var(--purple);
	}

	.report-page :global([tabindex='-1']:focus:not(:focus-visible)) {
		outline: none;
	}

	.report-page a:focus-visible,
	.report-page button:focus-visible,
	.report-page summary:focus-visible,
	.report-page input:focus-visible,
	.report-page :global([tabindex='-1']:focus-visible),
	.pretest-actions :global(button:focus-visible) {
		outline: 3px solid var(--pink);
		outline-offset: 3px;
	}

	.skip-report {
		position: fixed;
		left: 1rem;
		top: -5rem;
		z-index: 99;
		background: light-dark(var(--color-primary-100), var(--color-primary-500));
		color: var(--color-secondary-950);
		border: 2px solid var(--ink);
		padding: 0.85rem 1.1rem;
		font-weight: 800;
	}

	.skip-report:focus {
		top: 1rem;
	}

	.report-header {
		background: var(--report-soft);
		border-bottom: 1px solid var(--line);
	}

	.download-bar {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.5rem 1rem;
		padding: 0.45rem clamp(1.25rem, 4vw, 4rem);
		border-bottom: 1px solid var(--line);
		font-size: 0.82rem;
		font-weight: 700;
		background: var(--report-paper);
	}

	.back-link {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		color: var(--purple);
	}

	.download-links {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 1.5rem;
	}

	.download-links a {
		color: var(--ink);
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		gap: 0.55rem;
	}

	.download-links a:hover {
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.download-links span {
		color: var(--purple);
		font-size: 0.7rem;
	}

	.report-hero {
		padding: clamp(1.75rem, 4vw, 3.25rem) clamp(1.25rem, 4vw, 4rem);
		display: grid;
		grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
		gap: clamp(1.75rem, 4vw, 3.5rem);
		align-items: start;
		color: var(--ink);
	}

	.report-header.motion-ready .hero-copy {
		animation: hero-arrive 450ms cubic-bezier(0.2, 0.7, 0.2, 1) both;
	}

	@keyframes hero-arrive {
		from {
			opacity: 0;
			transform: translateY(8px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	.kicker {
		font-size: 0.65rem;
		letter-spacing: 0.18em;
		font-weight: 800;
		display: flex;
		align-items: center;
		gap: 0.7rem;
		color: var(--purple);
	}

	.kicker > span {
		width: 22px;
		height: 4px;
		background: var(--pink);
		flex-shrink: 0;
	}

	.hero-copy .kicker {
		margin-bottom: 1.2rem;
	}

	.report-hero h1 {
		font-size: clamp(2.6rem, 4.8vw, 4.9rem);
		line-height: 0.97;
		letter-spacing: -0.055em;
	}

	.hero-deck {
		font-size: clamp(1.1rem, 1.5vw, 1.4rem);
		line-height: 1.35;
		margin-top: 1.15rem !important;
		max-width: 34rem;
		font-weight: 700;
	}

	.hero-description {
		max-width: 38rem;
		margin-top: 0.75rem !important;
		line-height: 1.6;
		font-size: 0.95rem;
		color: var(--muted);
	}

	.hero-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.75rem 1.5rem;
		margin-top: 1.35rem;
		padding-top: 1rem;
		border-top: 1px solid var(--line);
	}

	.edition {
		font-size: 0.68rem;
		color: var(--purple);
		line-height: 1.6;
	}

	.edition span {
		padding: 0 0.35rem;
	}

	.report-search {
		background: var(--report-paper);
		border: 1px solid var(--report-border);
		border-top: 4px solid var(--purple);
		padding: 1.25rem 1.4rem;
	}

	.report-search > label {
		display: block;
		font-size: 0.88rem;
		font-weight: 800;
		letter-spacing: 0.01em;
		margin-bottom: 0.7rem;
	}

	.search-line {
		border-bottom: 2px solid var(--ink);
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}

	.search-line > span {
		color: var(--purple);
		font-size: 1.5rem;
		line-height: 1;
	}

	.search-line input {
		box-sizing: border-box;
		background: transparent;
		border: 0;
		outline: 0;
		box-shadow: none;
		flex: 1;
		min-width: 0;
		min-height: 44px;
		padding: 0.65rem 0;
		color: var(--ink);
		font-size: 1rem;
	}

	.search-line button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		box-sizing: border-box;
		min-width: 44px;
		min-height: 44px;
		border: 1px solid var(--line);
		background: var(--report-soft);
		color: var(--ink);
		font-size: 0.75rem;
		font-weight: 700;
		padding: 0.5rem 0.75rem;
		cursor: pointer;
	}

	#search-hint {
		font-size: 0.75rem;
		color: var(--muted);
		line-height: 1.5;
		margin-top: 0.65rem;
	}

	.search-chips {
		display: flex;
		gap: 0.45rem;
		flex-wrap: wrap;
		margin-top: 0.75rem;
	}

	.search-chips button {
		display: inline-flex;
		align-items: center;
		box-sizing: border-box;
		min-height: 44px;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--report-border);
		color: var(--purple);
		font-size: 0.78rem;
		font-weight: 700;
		background: var(--report-soft);
		cursor: pointer;
	}

	.search-chips button:hover {
		border-color: var(--ink);
		background: light-dark(var(--color-primary-100), var(--color-primary-500));
		color: var(--color-secondary-950);
	}

	.search-results {
		margin-top: 1rem;
		border-top: 2px solid var(--ink);
		max-height: 24rem;
		overflow-y: auto;
	}

	.search-results-bar {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 1rem;
		padding: 0.35rem 0;
		border-bottom: 1px solid var(--line);
	}

	.search-results-bar p {
		font-size: 0.74rem;
		font-weight: 700;
		color: var(--muted);
	}

	.search-results-bar button {
		display: inline-flex;
		align-items: center;
		box-sizing: border-box;
		min-height: 44px;
		border: 0;
		background: none;
		color: var(--purple);
		font-size: 0.78rem;
		font-weight: 700;
		text-decoration: underline;
		cursor: pointer;
		padding: 0.4rem 0.35rem;
	}

	.search-hit {
		display: grid;
		grid-template-columns: 9.5rem minmax(0, 1fr) 1.25rem;
		align-items: start;
		gap: 0.85rem;
		text-align: left;
		width: 100%;
		min-height: 44px;
		box-sizing: border-box;
		border: 0;
		border-bottom: 1px solid var(--line);
		padding: 0.85rem 0.35rem;
		background: transparent;
		color: var(--ink);
		cursor: pointer;
	}

	.search-hit:hover {
		background: var(--report-soft);
	}

	.hit-meta {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
	}

	.hit-meta strong {
		font-size: 0.68rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--purple);
	}

	.hit-meta small {
		font-size: 0.68rem;
		color: var(--muted);
		line-height: 1.35;
	}

	.hit-body {
		display: block;
		min-width: 0;
	}

	.hit-body strong {
		display: block;
		font-size: 0.86rem;
		font-weight: 700;
		line-height: 1.35;
	}

	.search-excerpt {
		display: block;
		margin-top: 0.3rem;
		font-size: 0.78rem;
		font-weight: 400;
		color: var(--muted);
		line-height: 1.45;
	}

	.search-hit b {
		color: var(--pink);
		font-size: 0.9rem;
	}

	.mode-bar {
		position: sticky;
		top: var(--app-header-height, 73px);
		z-index: 20;
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		background: light-dark(var(--color-primary-100), var(--color-surface-900));
		border-top: 1px solid var(--ink);
		border-bottom: 2px solid var(--ink);
	}

	.mode-tab {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.6rem;
		min-width: 0;
		min-height: 44px;
		box-sizing: border-box;
		padding: 0.9rem 1rem;
		border: 0;
		border-right: 1px solid var(--ink);
		border-bottom: 4px solid transparent;
		background: transparent;
		color: var(--ink);
		font-family: 'Space Grotesk', Arial, sans-serif;
		font-size: 0.86rem;
		font-weight: 800;
		letter-spacing: -0.01em;
		cursor: pointer;
		text-align: center;
	}

	.mode-tab:last-child {
		border-right: 0;
	}

	.mode-tab:hover {
		background: color-mix(in srgb, var(--report-paper) 55%, transparent);
	}

	.mode-tab.active {
		background: var(--report-paper);
		border-bottom-color: var(--pink);
	}

	.mode-index {
		font-size: 0.68rem;
		font-weight: 800;
		letter-spacing: 0.1em;
		color: var(--pink);
	}

	.mode-label-short {
		display: none;
	}

	.mode-panel {
		scroll-margin-top: var(--report-sticky-offset, 132px);
	}

	.mode-panel:focus-visible {
		outline-offset: -3px;
	}

	.mode-panel[hidden] {
		display: none;
	}

	.section-pad {
		padding: clamp(2.25rem, 5vw, 4.5rem) clamp(1.25rem, 4vw, 4rem);
		scroll-margin-top: var(--report-scroll-margin, 140px);
	}

	.planner-section {
		padding-bottom: 2rem;
	}

	.gallery-section {
		padding-top: 2.5rem;
		border-top: 1px solid var(--line);
		background: var(--report-paper);
	}

	.evidence-section {
		background: var(--report-paper);
	}

	.reading-section {
		background: var(--report-paper);
		border-top: 1px solid var(--line);
	}

	.takeaways-intro {
		max-width: 48rem;
		margin-bottom: 2rem;
	}

	.takeaways-intro .kicker {
		margin-bottom: 1rem;
	}

	.takeaways-intro h2 {
		font-size: clamp(2rem, 3.8vw, 3.6rem);
		line-height: 1.05;
	}

	.takeaways-intro > p:last-child {
		margin-top: 1rem;
		line-height: 1.65;
		color: var(--muted);
		max-width: 43rem;
	}

	.quick-takeaways {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0 2.5rem;
		list-style: none;
		margin: 0;
		padding: 0;
	}

	.quick-takeaways li {
		display: flex;
		align-items: flex-start;
		gap: 1rem;
		padding: 1.35rem 0;
		border-top: 1px solid var(--line);
	}

	.takeaway-number {
		flex-shrink: 0;
		color: var(--pink);
		font-size: 0.75rem;
		font-weight: 800;
		padding-top: 0.2rem;
	}

	.quick-takeaways h3 {
		font-size: 1.05rem;
		line-height: 1.4;
		letter-spacing: -0.015em;
	}

	.quick-takeaways p {
		font-size: 0.9rem;
		line-height: 1.65;
		color: var(--muted);
		margin-top: 0.45rem;
	}

	.takeaway-example {
		display: grid;
		grid-template-columns: 1.25fr 1fr;
		align-items: center;
		gap: 2rem;
		background: var(--report-soft);
		color: var(--ink);
		border: 1px solid var(--line);
		border-top: 4px solid var(--pink);
		padding: clamp(1.4rem, 3vw, 2.25rem);
		margin-top: 1.5rem;
	}

	.takeaway-example blockquote {
		font-size: clamp(1.35rem, 2.3vw, 1.85rem);
		font-weight: 800;
		line-height: 1.25;
		margin: 0.85rem 0;
		letter-spacing: -0.03em;
	}

	.takeaway-example blockquote + p {
		font-size: 0.88rem;
		line-height: 1.6;
		color: var(--muted);
	}

	.first-principle {
		padding: 1rem 1.25rem;
		border-left: 4px solid var(--pink);
		background: var(--report-soft);
		line-height: 1.6;
		margin-bottom: 2rem !important;
	}

	.example-tabs {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}

	.example-tabs button {
		border: 1px solid var(--line);
		background: var(--report-paper);
		color: var(--purple);
		font-size: 0.7rem;
		font-weight: 800;
		letter-spacing: 0.12em;
		padding: 0.45rem 0.8rem;
		min-height: 2.75rem;
		cursor: pointer;
	}

	.example-tabs button[aria-pressed='true'] {
		background: var(--purple);
		border-color: var(--purple);
		color: var(--report-paper);
	}

	.example-poster {
		width: 100%;
		max-width: 260px;
		justify-self: center;
		aspect-ratio: 8.5 / 11;
		object-fit: cover;
		box-shadow: 0 18px 40px color-mix(in srgb, var(--color-surface-950) 30%, transparent);
		transform: rotate(2deg);
	}

	.pretest {
		display: grid;
		grid-template-columns: 1.4fr 1fr;
		gap: 2rem;
		align-items: end;
		padding: clamp(1.4rem, 3vw, 2.25rem);
		border: 2px solid var(--purple);
		margin-top: 1.5rem;
	}

	.pretest .kicker {
		color: var(--purple);
		margin-bottom: 0.8rem;
	}

	.pretest h3 {
		font-size: 1.35rem;
	}

	.pretest ol {
		margin: 1rem 0;
		padding-left: 1.4rem;
		list-style: decimal;
		line-height: 1.8;
		font-weight: 700;
	}

	.pretest p:last-child {
		color: var(--muted);
		font-size: 0.9rem;
		line-height: 1.6;
	}

	.pretest-actions {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 0.85rem;
	}

	.takeaway-actions {
		margin-top: 1.25rem;
		display: flex;
		flex-direction: column;
		gap: 0.85rem;
		align-items: flex-start;
	}

	.primary-link,
	.pretest-actions :global(.primary-link) {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		gap: 1.25rem;
		background: light-dark(var(--color-primary-100), var(--color-primary-500));
		color: var(--color-secondary-950);
		border: 2px solid var(--ink);
		padding: 0.85rem 1.15rem;
		font-weight: 800;
		font-size: 0.86rem;
		cursor: pointer;
	}

	.primary-link:hover,
	.pretest-actions :global(.primary-link:hover) {
		background: var(--report-paper);
		color: var(--ink);
	}

	.secondary-mode-link {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		border: 0;
		background: none;
		padding: 0.5rem 0;
		color: var(--purple);
		font-size: 0.82rem;
		font-weight: 800;
		text-align: left;
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}

	.section-heading {
		display: flex;
		justify-content: space-between;
		align-items: flex-end;
		gap: 2rem;
		margin-bottom: 2.25rem;
	}

	.section-heading h2 {
		font-size: clamp(2rem, 3.8vw, 3.8rem);
		line-height: 1.03;
	}

	.section-heading .kicker {
		margin-bottom: 1rem;
	}

	.section-heading > p {
		max-width: 24rem;
		line-height: 1.65;
		font-size: 0.95rem;
		color: var(--muted);
	}

	.reading-toolbar {
		position: static;
		background: var(--report-soft);
		display: flex;
		gap: 0.5rem 1.25rem;
		align-items: center;
		flex-wrap: wrap;
		border-top: 2px solid var(--ink);
		border-bottom: 1px solid var(--line);
		padding: 0.65rem 1.1rem;
		margin-bottom: 0.5rem;
	}

	.reading-toolbar :global {
		.chapter-jump {
			display: flex;
			flex-wrap: wrap;
			gap: 0.6rem;
			align-items: center;
			font-size: 0.8rem;
			font-weight: 700;
			max-width: 100%;
		}

		.chapter-jump select {
			box-sizing: border-box;
			min-height: 44px;
			color: var(--ink);
			background: var(--report-paper);
			border: 1px solid var(--report-border);
			border-radius: 0;
			padding: 0.55rem 2rem 0.55rem 0.7rem;
			max-width: 24rem;
			font-family: inherit;
			font-size: 1rem;
		}

		.chapter-jump select:focus-visible,
		.chapter-jump button:focus-visible {
			outline: 3px solid var(--purple);
			outline-offset: 2px;
		}

		.chapter-jump button {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			min-height: 44px;
			box-sizing: border-box;
			background: var(--ink);
			color: var(--report-paper);
			border: 1px solid var(--ink);
			border-radius: 0;
			padding: 0.5rem 1rem;
			font-size: 0.82rem;
			font-weight: 800;
			letter-spacing: 0.06em;
			text-transform: uppercase;
			cursor: pointer;
		}

		.chapter-jump button:hover {
			background: var(--purple);
			border-color: var(--purple);
		}
	}

	.reading-toolbar button {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		background: none;
		color: var(--purple);
		border: 0;
		padding: 0.5rem 0.25rem;
		font-size: 0.82rem;
		font-weight: 800;
		cursor: pointer;
	}

	.reading-toolbar button:hover,
	.reading-toolbar a:hover {
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.reading-toolbar a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		padding: 0.5rem 0.25rem;
		font-size: 0.82rem;
		margin-left: auto;
		color: var(--purple);
		font-weight: 800;
	}

	.report-reading > details {
		border-bottom: 1px solid var(--line);
		scroll-margin-top: var(--report-scroll-margin, 140px);
	}

	.report-reading > details > summary {
		display: flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		gap: 1rem;
		padding: 1.35rem 0;
		cursor: pointer;
		list-style: none;
	}

	.report-reading > details > summary::-webkit-details-marker {
		display: none;
	}

	.report-reading h3 {
		font-size: 1.1rem;
		line-height: 1.35;
		letter-spacing: -0.015em;
		text-transform: none;
	}

	.chapter-number {
		min-width: 2.5rem;
		font-size: 0.68rem;
		color: var(--pink);
		font-weight: 800;
	}

	.expand-icon {
		margin-left: auto;
		font-size: 1.5rem;
		font-weight: 400;
		color: var(--purple);
	}

	.report-reading > details[open] > summary .expand-icon {
		transform: rotate(45deg);
	}

	.chapter-links {
		display: flex;
		flex-wrap: wrap;
		gap: 0.15rem 1.2rem;
		margin: 0 0 1.6rem 3.5rem;
		max-width: 70ch;
		padding: 0.8rem 1.1rem;
		background: var(--report-soft);
		border-left: 4px solid var(--purple);
		border-radius: 0;
	}

	.chapter-links span {
		width: 100%;
		font-size: 0.75rem;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}

	.chapter-links a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		padding: 0.35rem 0;
		font-size: 0.88rem;
		text-decoration: underline;
		text-underline-offset: 3px;
		color: var(--purple);
	}

	.chapter-copy {
		padding: 0.25rem 0 2.5rem 3.5rem;
		max-width: 76ch;
		font-size: 1.08rem;
		line-height: 1.82;
	}

	.chapter-copy :global(p) {
		margin: 0 0 1.15rem;
	}

	.chapter-copy :global(h2),
	.chapter-copy :global(h3) {
		font-size: 1.32rem !important;
		line-height: 1.3;
		color: var(--purple) !important;
		margin: 1.8rem 0 0.8rem !important;
		letter-spacing: -0.02em !important;
		text-transform: none;
	}

	.chapter-copy :global(h2:first-child) {
		margin-top: 0 !important;
	}

	.chapter-copy :global(a) {
		color: var(--purple);
		text-decoration: underline;
		text-underline-offset: 3px;
		overflow-wrap: anywhere;
	}

	.chapter-copy :global(table a) {
		display: inline-flex;
		align-items: center;
		box-sizing: border-box;
		min-width: 24px;
		min-height: 24px;
		padding: 0.2rem 0.25rem;
		line-height: 1.3;
	}

	.chapter-copy :global(ul),
	.chapter-copy :global(ol) {
		padding-left: 1.4rem;
		margin: 1rem 0;
		list-style: revert;
	}

	.chapter-copy :global(li) {
		margin: 0.45rem 0;
	}

	.chapter-copy :global(.lead),
	.chapter-copy :global(.notice) {
		background: var(--cream);
		border-left: 4px solid var(--pink);
		padding: 1rem 1.2rem;
		margin-bottom: 1.6rem;
	}

	.chapter-copy :global(.lead ul) {
		margin: 0.4rem 0 0;
	}

	.chapter-copy :global(figure) {
		margin: 2rem 0;
		scroll-margin-top: var(--report-scroll-margin, 140px);
	}

	.chapter-copy :global(img) {
		width: 100%;
		height: auto;
		display: block;
		background: var(--color-surface-50);
	}

	.chapter-copy :global(figcaption) {
		font-size: 0.8rem;
		line-height: 1.6;
		margin-top: 0.75rem;
		color: var(--muted);
	}

	.chapter-copy :global(.chapter-table-wrap) {
		margin: 1.5rem 0;
		max-width: 100%;
	}

	.chapter-copy :global(.chapter-table-cue) {
		display: none;
		justify-content: flex-end;
		margin-bottom: 0.35rem;
		font-size: 0.74rem;
		font-weight: 700;
		color: var(--purple);
		white-space: nowrap;
	}

	.chapter-copy :global(.chapter-table-wrap.is-overflowing .chapter-table-cue) {
		display: flex;
	}

	.chapter-copy :global(.chapter-table-stage) {
		position: relative;
		max-width: 100%;
	}

	.chapter-copy :global(.chapter-table-scroll) {
		overflow-x: auto;
		-webkit-overflow-scrolling: touch;
		max-width: 100%;
	}

	.chapter-copy :global(.chapter-table-scroll:focus-visible) {
		outline: 3px solid var(--pink);
		outline-offset: 3px;
	}

	.chapter-copy :global(.chapter-table-fade) {
		display: none;
		pointer-events: none;
		position: absolute;
		inset: 0 0 0 auto;
		width: 2rem;
		background: linear-gradient(to left, var(--report-paper), transparent);
	}

	.chapter-copy
		:global(.chapter-table-wrap.is-overflowing:not(.is-scrolled-end) .chapter-table-fade) {
		display: block;
	}

	.chapter-copy :global(table) {
		border-collapse: collapse;
		font-size: 0.8rem;
		line-height: 1.5;
		width: 100%;
		margin: 0;
	}

	.chapter-copy :global(td),
	.chapter-copy :global(th) {
		border: 1px solid var(--line);
		padding: 0.8rem;
		vertical-align: top;
		min-width: 100px;
	}

	.chapter-copy :global(th) {
		background: var(--report-soft);
		text-align: left;
	}

	.chapter-copy :global(tr:nth-child(even)) {
		background: var(--report-paper);
	}

	.chapter-copy :global([id]) {
		scroll-margin-top: var(--report-scroll-margin, 140px);
	}

	.chapter-interactive {
		margin: 1.5rem 0 2rem;
		padding: 0;
		border-radius: 0;
		background: var(--report-paper);
	}

	.chapter-kit-callout {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 1.5rem;
		margin: 0 0 2.5rem 3.5rem;
		max-width: 76ch;
		padding: 1.5rem;
		background: var(--report-soft);
		border: 1px solid var(--line);
		border-top: 4px solid var(--purple);
	}

	.chapter-kit-callout > div {
		max-width: 44ch;
	}

	.chapter-kit-callout h4 {
		font-family: 'Space Grotesk', Arial, sans-serif;
		font-size: 1.2rem;
		font-weight: 800;
		margin: 0.5rem 0;
	}

	.chapter-kit-callout p:last-child {
		font-size: 0.9rem;
		line-height: 1.6;
		color: var(--muted);
	}

	.report-footer {
		display: flex;
		align-items: center;
		gap: 1.5rem;
		background: var(--report-soft);
		border-top: 1px solid var(--line);
		color: var(--ink);
		padding: 2.25rem clamp(1.25rem, 4vw, 4rem);
	}

	.report-footer img {
		width: 48px;
		height: 48px;
	}

	.report-footer p {
		font-size: 1.15rem;
		font-weight: 800;
		margin-bottom: 0.25rem;
	}

	.report-footer div {
		max-width: 42rem;
	}

	.report-footer span {
		font-size: 0.76rem;
		color: var(--muted);
		line-height: 1.6;
	}

	.report-footer > a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
		box-sizing: border-box;
		margin-left: auto;
		color: var(--purple);
		font-size: 0.82rem;
		font-weight: 800;
		white-space: nowrap;
	}

	@media (max-width: 960px) {
		.report-hero {
			grid-template-columns: 1fr;
		}
	}

	@media (max-width: 720px) {
		.download-bar {
			align-items: flex-start;
			flex-direction: column;
			gap: 0.1rem;
		}

		.download-links {
			gap: 0.1rem 1rem;
			font-size: 0.76rem;
		}

		.mode-index,
		.mode-label-full {
			display: none;
		}

		.mode-label-short {
			display: inline;
		}

		.mode-tab {
			flex-direction: row;
			gap: 0;
			height: 44px;
			min-height: 44px;
			padding: 0 0.5rem;
			font-size: 0.78rem;
			line-height: 1;
			white-space: nowrap;
			border-bottom-width: 3px;
		}

		.quick-takeaways,
		.takeaway-example,
		.pretest {
			grid-template-columns: 1fr;
		}

		.example-poster {
			max-width: 200px;
		}

		.section-heading {
			display: block;
		}

		.section-heading > p {
			max-width: none;
			margin-top: 1rem;
		}

		.reading-toolbar :global {
			.chapter-jump {
				width: 100%;
			}

			.chapter-jump select {
				min-width: 0;
				flex: 1;
			}
		}

		.reading-toolbar a {
			margin-left: 0;
		}

		.search-hit {
			grid-template-columns: minmax(0, 1fr) 1.25rem;
		}

		.hit-meta {
			grid-column: 1 / -1;
			flex-direction: row;
			flex-wrap: wrap;
			gap: 0.5rem;
		}

		.chapter-links,
		.chapter-copy,
		.chapter-kit-callout {
			margin-left: 0;
			padding-left: 0;
		}

		.chapter-links,
		.chapter-kit-callout {
			padding-left: 1rem;
		}

		.chapter-copy {
			font-size: 0.96rem;
		}

		.chapter-copy :global(table a) {
			min-width: 44px;
			min-height: 44px;
			padding: 0.45rem 0.5rem;
		}

		.report-reading > details > summary {
			gap: 0.65rem;
		}

		.chapter-number {
			min-width: 2rem;
		}

		.report-reading h3 {
			font-size: 1rem;
		}

		.report-footer {
			align-items: flex-start;
			flex-wrap: wrap;
		}

		.report-footer div {
			flex: 1;
			min-width: 200px;
		}

		.report-footer > a {
			margin-left: 0;
		}
	}

	@media (max-width: 480px) {
		.chapter-copy :global(td),
		.chapter-copy :global(th) {
			min-width: 84px;
			padding: 0.6rem;
		}
	}

	@media (pointer: coarse) {
		.chapter-copy :global(table a) {
			min-width: 44px;
			min-height: 44px;
			padding: 0.45rem 0.5rem;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		* {
			scroll-behavior: auto;
		}
		.report-header.motion-ready .hero-copy {
			animation: none;
		}
	}

	@media print {
		:global(html:has(.report-page)),
		:global(html.dark:has(.report-page)),
		:global(body:has(.report-page)) {
			color-scheme: light;
			background: var(--color-surface-50) !important;
		}
		:global(body:has(.report-page))::before,
		:global(body:has(.report-page))::after,
		:global(body:has(.report-page) .app-header),
		:global(body:has(.report-page) .app-rail) {
			display: none !important;
		}
		:global(body:has(.report-page) div:has(> main)) {
			display: block !important;
		}
		:global(body:has(.report-page) main) {
			padding: 0 !important;
		}
		.report-page,
		.report-page :global(*) {
			visibility: visible;
			color-scheme: light;
			transition: none !important;
			animation: none !important;
		}
		.report-page {
			--report-paper: var(--color-surface-50);
			--report-soft: color-mix(in srgb, var(--color-secondary-50) 24%, var(--color-surface-50));
			--report-border: var(--color-secondary-400);
			--purple: var(--color-secondary-700);
			--pink: var(--color-tertiary-700);
			--ink: var(--color-secondary-950);
			--cream: var(--report-soft);
			--muted: var(--color-surface-700);
			--line: var(--color-secondary-200);
			margin: 0;
			background: var(--report-paper);
			color: var(--ink);
			color-scheme: light;
		}

		#panel-read.mode-panel.read-workspace[hidden] {
			display: block !important;
		}

		.report-header,
		.mode-bar,
		.start-section,
		.campaign-workspace,
		.evidence-workspace,
		.report-footer,
		.reading-toolbar,
		.chapter-kit-callout,
		.chapter-interactive {
			display: none !important;
		}

		.reading-section {
			padding: 0;
			border-top: 0;
		}

		.chapter-copy {
			padding-left: 0;
		}

		.report-reading > details {
			break-inside: auto;
		}

		.report-reading > details::details-content {
			display: block;
			content-visibility: visible;
		}

		.chapter-copy :global(figure) {
			break-inside: avoid;
		}

		.chapter-copy :global(.chapter-table-cue),
		.chapter-copy :global(.chapter-table-fade) {
			display: none !important;
		}

		.chapter-copy :global(.chapter-table-scroll) {
			overflow: visible !important;
		}

		.chapter-copy :global(table a) {
			min-width: 24px;
			min-height: 24px;
			padding: 0.2rem 0.25rem;
		}
	}
</style>
