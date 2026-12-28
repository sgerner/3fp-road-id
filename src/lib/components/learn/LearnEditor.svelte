<script>
	import { onMount, tick } from 'svelte';
	import '@toast-ui/editor/dist/toastui-editor.css';
	import { attachLearnEditorAccessibility } from '#lib/learn/editorAccessibility.js';

	let {
		name = 'bodyMarkdown',
		modeName = 'editorMode',
		value = '',
		mode = 'wysiwyg',
		height = '560px',
		placeholder = 'Write something useful.',
		label = 'Article',
		ariaLabel = '',
		onReady = null,
		onChange = null
	} = $props();

	const instanceId = $props.id();
	const labelId = `${instanceId}-label`;
	const hasVisibleLabel = $derived(Boolean(String(label ?? '').trim()));
	const resolvedAriaLabel = $derived(
		String(ariaLabel ?? '').trim() ||
			String(label ?? '').trim() ||
			String(placeholder ?? '').trim() ||
			'Rich text editor'
	);

	/** @type {HTMLDivElement | null} */
	let editorEl = $state(null);
	/** @type {HTMLTextAreaElement | null} */
	let textareaEl = $state(null);
	/** @type {HTMLInputElement | null} */
	let modeEl = $state(null);
	let currentMode = $state('wysiwyg');
	let lastExternalValue = '';
	/** @type {any} */
	let editor = null;
	/** @type {any} */
	let detachAccessibility = null;
	let hydrated = $state(false);
	let ready = $state(false);

	$effect(() => {
		if (!ready) {
			currentMode = mode === 'markdown' ? 'markdown' : 'wysiwyg';
		}
	});

	$effect(() => {
		const nextLabelId = hasVisibleLabel ? labelId : '';
		const nextAriaLabel = resolvedAriaLabel;
		if (!ready || !detachAccessibility) return;
		detachAccessibility.sync({
			labelId: nextLabelId,
			ariaLabel: nextAriaLabel
		});
	});

	function syncHiddenFields() {
		if (!editor || !textareaEl || !modeEl) return;
		const markdown = editor.getMarkdown();
		textareaEl.value = markdown;
		currentMode = editor.isMarkdownMode() ? 'markdown' : 'wysiwyg';
		modeEl.value = currentMode;
		onChange?.(markdown);
	}

	function changeMode(nextMode) {
		if (!editor || !ready) return;
		editor.changeMode(nextMode === 'markdown' ? 'markdown' : 'wysiwyg', true);
		detachAccessibility?.sync({
			labelId: hasVisibleLabel ? labelId : '',
			ariaLabel: resolvedAriaLabel
		});
		syncHiddenFields();
	}

	/**
	 * @param {{ url?: string, altText?: string, fileName?: string, isImage?: boolean, isDecorative?: boolean, markdown?: string }} [media]
	 */
	function insertMedia(media = {}) {
		if (!editor || !ready) return false;
		const url = String(media.url ?? '').trim();
		const markdown = String(media.markdown ?? '').trim();
		try {
			if (editor.isMarkdownMode()) {
				const snippet = markdown || url;
				if (!snippet) return false;
				editor.insertText(snippet);
			} else if (media.isImage && url) {
				editor.exec('addImage', {
					imageUrl: url,
					altText: media.isDecorative ? '' : String(media.altText ?? '').trim()
				});
			} else if (url) {
				editor.exec('addLink', {
					linkUrl: url,
					linkText: String(media.fileName ?? '').trim() || url
				});
			} else if (markdown) {
				editor.insertText(markdown);
			} else {
				return false;
			}
			editor.focus();
			syncHiddenFields();
			return true;
		} catch {
			return false;
		}
	}

	function insertSnippet(text) {
		if (!editor || !ready || !text) return false;
		const trimmed = String(text).trim();
		if (!editor.isMarkdownMode()) {
			const imageMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
			if (imageMatch) {
				return insertMedia({
					isImage: true,
					url: imageMatch[2],
					altText: imageMatch[1],
					isDecorative: imageMatch[1] === '',
					markdown: String(text)
				});
			}
			const linkMatch = trimmed.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
			if (linkMatch) {
				return insertMedia({
					isImage: false,
					url: linkMatch[2],
					fileName: linkMatch[1],
					markdown: String(text)
				});
			}
		}
		try {
			editor.insertText(text);
			editor.focus();
			syncHiddenFields();
			return true;
		} catch {
			return false;
		}
	}

	function setMarkdown(nextValue) {
		if (!editor || !ready) return false;
		const normalized = String(nextValue ?? '');
		try {
			editor.setMarkdown(normalized, false);
			lastExternalValue = normalized;
			syncHiddenFields();
			editor.focus();
			return true;
		} catch {
			return false;
		}
	}

	$effect(() => {
		const normalized = String(value ?? '');
		if (!ready || !editor) {
			lastExternalValue = normalized;
			return;
		}
		if (normalized === lastExternalValue) return;
		if (editor.getMarkdown() !== normalized) {
			editor.setMarkdown(normalized, false);
			syncHiddenFields();
		}
		lastExternalValue = normalized;
	});

	onMount(() => {
		let destroyed = false;
		hydrated = true;
		void (async () => {
			const [, mod] = await Promise.all([tick(), import('@toast-ui/editor')]);
			if (destroyed) return;
			const Editor = mod.Editor;

			editor = new Editor({
				el: editorEl,
				height,
				initialEditType: mode === 'markdown' ? 'markdown' : 'wysiwyg',
				initialValue: value || '',
				hideModeSwitch: true,
				placeholder,
				usageStatistics: false,
				events: {
					change: syncHiddenFields
				}
			});

			detachAccessibility = attachLearnEditorAccessibility(editorEl, {
				editor,
				labelId: hasVisibleLabel ? labelId : '',
				ariaLabel: resolvedAriaLabel
			});

			ready = true;
			syncHiddenFields();
			onReady?.({
				insertMedia,
				insertSnippet,
				setMarkdown,
				focus: () => editor?.focus?.(),
				getMarkdown: () => editor?.getMarkdown?.() ?? ''
			});
		})();

		return () => {
			destroyed = true;
			ready = false;
			onReady?.(null);
			detachAccessibility?.destroy?.();
			detachAccessibility = null;
			editor?.destroy?.();
			editor = null;
		};
	});
</script>

<div class="learn-editor-shell space-y-3">
	{#if hydrated}
		<div class="flex flex-wrap items-center justify-between gap-3">
			{#if hasVisibleLabel}
				<p id={labelId} class="label">{label}</p>
			{/if}
			<div
				class="border-surface-500/30 bg-surface-900 inline-flex border-2 p-1"
				role="group"
				aria-label="Editor format"
			>
				<button
					type="button"
					aria-pressed={currentMode !== 'markdown'}
					class="inline-flex items-center justify-center px-3 py-1.5 text-xs font-bold tracking-wider uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {currentMode !==
					'markdown'
						? 'bg-primary-500 text-surface-950'
						: 'text-surface-200 hover:bg-surface-800'}"
					onclick={() => changeMode('wysiwyg')}
				>
					Rich text
				</button>
				<button
					type="button"
					aria-pressed={currentMode === 'markdown'}
					class="inline-flex items-center justify-center px-3 py-1.5 text-xs font-bold tracking-wider uppercase transition pointer-coarse:min-h-11 pointer-coarse:min-w-11 {currentMode ===
					'markdown'
						? 'bg-primary-500 text-surface-950'
						: 'text-surface-200 hover:bg-surface-800'}"
					onclick={() => changeMode('markdown')}
				>
					Markdown
				</button>
			</div>
		</div>
	{:else if hasVisibleLabel}
		<label for={`${instanceId}-fallback`} id={labelId} class="label block">{label}</label>
	{/if}

	<div class="learn-editor border-surface-500/30 overflow-hidden border-2" hidden={!hydrated}>
		<div bind:this={editorEl}></div>
	</div>

	<textarea
		id={`${instanceId}-fallback`}
		bind:this={textareaEl}
		{name}
		rows="10"
		class="textarea w-full"
		{placeholder}
		aria-label={hasVisibleLabel ? undefined : resolvedAriaLabel}
		aria-labelledby={hasVisibleLabel ? labelId : undefined}
		hidden={hydrated}
		readonly={hydrated}
		oninput={(event) => {
			if (!hydrated) {
				onChange?.(event.currentTarget.value);
			}
		}}>{value}</textarea
	>
	<input bind:this={modeEl} name={modeName} type="hidden" value={mode} />
</div>

<style>
	.learn-editor-shell,
	.learn-editor {
		min-width: 0;
		max-width: 100%;
	}

	.learn-editor {
		color-scheme: dark;
		background-color: var(--color-surface-950);
	}

	.learn-editor-shell [role='group'][aria-label='Editor format'] {
		flex-wrap: wrap;
		max-width: 100%;
	}

	@media (pointer: coarse) {
		.learn-editor-shell [role='group'][aria-label='Editor format'] button {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			min-width: 2.75rem;
			min-height: 2.75rem;
		}
	}

	.learn-editor :global(.toastui-editor-contents),
	.learn-editor :global(.toastui-editor-defaultUI .ProseMirror) {
		font-size: 16px;
		line-height: 1.75;
	}

	/* Toast UI Editor Customizations for Dark Theme */
	:global(.toastui-editor-defaultUI) {
		border: none !important;
	}

	:global(.toastui-editor-toolbar) {
		background: color-mix(in oklab, var(--color-surface-800) 95%, transparent) !important;
		border-bottom: 1px solid color-mix(in oklab, var(--color-surface-600) 25%, transparent) !important;
		padding: 8px !important;
	}

	/* Toolbar buttons - no background styling */
	:global(.toastui-editor-toolbar button) {
		border: 1px solid color-mix(in oklab, var(--color-surface-400) 20%, transparent) !important;
		border-radius: 0 !important;
		margin: 0 2px !important;
		min-width: 32px !important;
		min-height: 32px !important;
	}

	@media (pointer: coarse) {
		.learn-editor :global(.toastui-editor-toolbar) {
			height: auto !important;
		}

		.learn-editor :global(.toastui-editor-defaultUI-toolbar) {
			height: auto;
			min-height: 2.75rem;
			align-items: center;
		}

		.learn-editor :global(.toastui-editor-toolbar-group) {
			align-items: center;
		}

		.learn-editor :global(.toastui-editor-dropdown-toolbar) {
			height: auto;
			min-height: 2.75rem;
			max-width: 100%;
			flex-wrap: wrap;
			align-items: center;
			border-radius: 0 !important;
		}

		.learn-editor :global(.toastui-editor-toolbar button),
		.learn-editor :global(.toastui-editor-dropdown-toolbar button) {
			min-width: 2.75rem !important;
			min-height: 2.75rem !important;
			border-radius: 0 !important;
		}

		.learn-editor :global(.toastui-editor-toolbar button.toastui-editor-toolbar-icons),
		.learn-editor :global(.toastui-editor-dropdown-toolbar button.toastui-editor-toolbar-icons) {
			padding: calc((2.75rem - 32px) / 2) !important;
			background-origin: content-box !important;
			background-clip: content-box !important;
		}
	}

	:global(.toastui-editor-toolbar button:hover) {
		border-color: color-mix(in oklab, var(--color-surface-300) 35%, transparent) !important;
	}

	:global(.toastui-editor-toolbar button.active) {
		border-color: color-mix(in oklab, var(--color-primary-400) 60%, transparent) !important;
	}

	/* The toolbar icons are white sprites on transparent - invert for dark theme */
	:global(.toastui-editor-toolbar-icons) {
		filter: invert(1) brightness(1.2) !important;
		opacity: 0.9 !important;
	}

	:global(.toastui-editor-toolbar button:hover .toastui-editor-toolbar-icons) {
		filter: invert(1) brightness(1.4) !important;
		opacity: 1 !important;
	}

	:global(.toastui-editor-toolbar button.active .toastui-editor-toolbar-icons) {
		filter: invert(1) brightness(1.4) !important;
		opacity: 1 !important;
	}

	:global(.toastui-editor-md-tab-container),
	:global(.toastui-editor-mode-switch) {
		background: color-mix(in oklab, var(--color-surface-800) 95%, transparent) !important;
		border-color: color-mix(in oklab, var(--color-surface-600) 25%, transparent) !important;
	}

	:global(.toastui-editor-md-tab-container button),
	:global(.toastui-editor-mode-switch button) {
		color: var(--color-surface-300) !important;
		background: transparent !important;
	}

	:global(.toastui-editor-md-tab-container button.active),
	:global(.toastui-editor-mode-switch button.active) {
		color: var(--color-primary-400) !important;
	}

	:global(.toastui-editor-defaultUI .ProseMirror) {
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent) !important;
		color: var(--color-surface-200) !important;
	}

	:global(.toastui-editor-md-preview .toastui-editor-contents) {
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent) !important;
	}

	:global(.toastui-editor-contents p),
	:global(.toastui-editor-contents li) {
		color: var(--color-surface-300) !important;
	}

	:global(.toastui-editor-ww-container),
	:global(.toastui-editor-md-container) {
		background: color-mix(in oklab, var(--color-surface-950) 70%, transparent) !important;
	}

	/* Ensure editor has proper min-height */
	:global(.toastui-editor .ProseMirror) {
		min-height: 200px !important;
	}

	@media only screen and (max-width: 480px) {
		.learn-editor :global(.toastui-editor-popup) {
			left: 0 !important;
			max-width: min(300px, 100%);
			margin-left: 0;
		}

		.learn-editor :global(.toastui-editor-dropdown-toolbar) {
			left: 0 !important;
			right: auto !important;
			max-width: 100%;
			height: auto;
			flex-wrap: wrap;
		}
	}
</style>
