import assert from 'node:assert/strict';
import test from 'node:test';
import { LAZY_IMAGE_PLACEHOLDER, lazyImage } from '../media/lazyImage.js';
import { isOptimizableImageHost, optimizedImageUrl, watchImageError } from '../media/optimized.js';

function createMockImage({
	src = 'https://club.example.org/logo.png',
	srcset = '',
	sizes = '',
	complete = false,
	naturalWidth = 0,
	dataset = {}
} = {}) {
	const listeners = new Map();
	const attributes = new Map();
	if (src) attributes.set('src', src);
	if (srcset) attributes.set('srcset', srcset);
	if (sizes) attributes.set('sizes', sizes);
	for (const [key, val] of Object.entries(dataset)) {
		const attrName = `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
		attributes.set(attrName, String(val));
	}
	return {
		_src: src,
		get src() {
			return this._src;
		},
		set src(value) {
			this._src = value;
			attributes.set('src', value);
		},
		srcset,
		sizes,
		get currentSrc() {
			return this._src;
		},
		complete,
		naturalWidth,
		dataset: /** @type {Record<string, string | undefined>} */ ({ ...dataset }),
		getAttribute(name) {
			return attributes.has(name) ? attributes.get(name) : null;
		},
		setAttribute(name, value) {
			attributes.set(name, String(value));
			if (name === 'srcset') this.srcset = String(value);
			if (name === 'sizes') this.sizes = String(value);
		},
		removeAttribute(name) {
			attributes.delete(name);
			if (name === 'srcset') this.srcset = '';
			if (name === 'sizes') this.sizes = '';
			if (name.startsWith('data-')) {
				const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
				delete this.dataset[camel];
			}
		},
		addEventListener(type, handler) {
			const set = listeners.get(type) ?? new Set();
			set.add(handler);
			listeners.set(type, set);
		},
		removeEventListener(type, handler) {
			listeners.get(type)?.delete(handler);
		},
		dispatchError() {
			for (const handler of listeners.get('error') ?? []) {
				handler({ type: 'error', currentTarget: this });
			}
		},
		listenerCount(type) {
			return listeners.get(type)?.size ?? 0;
		}
	};
}

test('optimizedImageUrl upgrades unproxied http:// URLs to https:// while leaving https:// and relative URLs intact', () => {
	assert.equal(isOptimizableImageHost('http://club.example.org/favicon.ico'), false);
	assert.equal(
		optimizedImageUrl('http://club.example.org/favicon.ico'),
		'https://club.example.org/favicon.ico'
	);
	assert.equal(
		optimizedImageUrl('HTTP://club.example.org/banner.jpg?size=lg'),
		'https://club.example.org/banner.jpg?size=lg'
	);
	assert.equal(
		optimizedImageUrl('https://club.example.org/banner.jpg'),
		'https://club.example.org/banner.jpg'
	);
	assert.equal(optimizedImageUrl('/images/default-ride.webp'), '/images/default-ride.webp');
	assert.equal(optimizedImageUrl(''), '');
});

test('optimizedImageUrl routes allowlisted hosts through /api/media/image', () => {
	assert.equal(
		isOptimizableImageHost('https://files.cdn.printful.com/files/abc/preview.png'),
		true
	);
	assert.equal(isOptimizableImageHost('http://pmbcaz.org/uploads/cover.jpg'), true);

	const printfulProxy = optimizedImageUrl('https://files.cdn.printful.com/files/abc/preview.png', {
		width: 768,
		quality: 64
	});
	assert.equal(
		printfulProxy,
		'/api/media/image?src=https%3A%2F%2Ffiles.cdn.printful.com%2Ffiles%2Fabc%2Fpreview.png&width=768&quality=64'
	);

	const httpAllowlistedProxy = optimizedImageUrl('http://pmbcaz.org/uploads/cover.jpg', {
		width: 96,
		height: 96,
		quality: 64
	});
	assert.equal(
		httpAllowlistedProxy,
		'/api/media/image?src=http%3A%2F%2Fpmbcaz.org%2Fuploads%2Fcover.jpg&width=96&quality=64&height=96'
	);
});

test('watchImageError triggers immediately during hydration when image already failed before mount', () => {
	const brokenBeforeHydration = createMockImage({
		src: '/api/media/image?src=https%3A%2F%2Ffiles.cdn.printful.com%2Fexpired.png',
		complete: true,
		naturalWidth: 0
	});
	let calls = 0;
	const action = watchImageError(brokenBeforeHydration, () => {
		calls += 1;
	});
	assert.equal(calls, 1);

	// Re-running update with the same broken src does not double-fire
	action.update(() => {
		calls += 1;
	});
	assert.equal(calls, 1);
	action.destroy();
	assert.equal(brokenBeforeHydration.listenerCount('error'), 0);
});

test('watchImageError ignores pending or loaded images until an error event occurs', () => {
	const pendingImage = createMockImage({
		src: 'https://club.example.org/logo.ico',
		complete: false,
		naturalWidth: 0
	});
	const loadedImage = createMockImage({
		src: 'https://club.example.org/cover.webp',
		complete: true,
		naturalWidth: 768
	});

	let failedUrls = [];
	const pendingAction = watchImageError(pendingImage, (node) => {
		failedUrls.push(node.src);
	});
	const loadedAction = watchImageError(loadedImage, (node) => {
		failedUrls.push(node.src);
	});

	assert.deepEqual(failedUrls, []);

	pendingImage.complete = true;
	pendingImage.naturalWidth = 0;
	pendingImage.dispatchError();
	assert.deepEqual(failedUrls, ['https://club.example.org/logo.ico']);

	pendingAction.destroy();
	loadedAction.destroy();
	pendingImage.dispatchError();
	assert.deepEqual(failedUrls, ['https://club.example.org/logo.ico']);
});

test('watchImageError clears srcset and sizes before applying fallbackSrc or callbacks and resets on navigation', () => {
	const responsiveImg = createMockImage({
		src: '/api/media/image?src=https%3A%2F%2Fvhrvkhrvdtzgpagcmkzd.supabase.co%2Fstorage%2Fv1%2Fobject%2Fpublic%2Fride-media%2Fbroken.jpg&width=800',
		srcset:
			'/api/media/image?src=broken&width=480 480w, /api/media/image?src=broken&width=800 800w',
		sizes: '(min-width: 1024px) 31vw, 50vw',
		complete: false,
		naturalWidth: 0
	});

	let observedDuringCallback = null;
	const action = watchImageError(responsiveImg, {
		fallbackSrc: '/images/default-ride.webp',
		onError: (node) => {
			observedDuringCallback = {
				srcset: node.srcset,
				sizes: node.sizes,
				srcsetAttr: node.getAttribute('srcset'),
				sizesAttr: node.getAttribute('sizes')
			};
		}
	});

	responsiveImg.complete = true;
	responsiveImg.naturalWidth = 0;
	responsiveImg.dispatchError();

	assert.deepEqual(observedDuringCallback, {
		srcset: '',
		sizes: '',
		srcsetAttr: null,
		sizesAttr: null
	});
	assert.equal(responsiveImg.src, '/images/default-ride.webp');
	assert.equal(responsiveImg.dataset.fallback, '1');

	// Simulate client-side navigation to a new image URL
	responsiveImg.src = '/api/media/image?src=https%3A%2F%2Ffiles.cdn.printful.com%2Fnext.png';
	responsiveImg.complete = false;
	responsiveImg.naturalWidth = 0;
	let secondErrorFired = false;
	action.update({
		fallbackSrc: '/images/default-ride.webp',
		onError: () => {
			secondErrorFired = true;
		}
	});
	assert.equal(responsiveImg.dataset.fallback, undefined);

	responsiveImg.complete = true;
	responsiveImg.naturalWidth = 0;
	responsiveImg.dispatchError();
	assert.equal(secondErrorFired, true);
	assert.equal(responsiveImg.src, '/images/default-ride.webp');

	action.destroy();
});

test('watchImageError preserves error handling when paired with lazyImage', () => {
	const lazyNode = createMockImage({
		src: LAZY_IMAGE_PLACEHOLDER,
		complete: true,
		naturalWidth: 1,
		dataset: {
			src: '/api/media/image?src=https%3A%2F%2Fvhrvkhrvdtzgpagcmkzd.supabase.co%2Fstorage%2Fv1%2Fobject%2Fpublic%2Fgroup-assets%2Flazy.jpg&width=800',
			srcset: '/api/media/image?src=lazy&width=480 480w, /api/media/image?src=lazy&width=800 800w',
			sizes: '50vw'
		}
	});

	let errorCount = 0;
	// Without IntersectionObserver in Node, lazyImage immediately loads data-src/data-srcset/data-sizes
	const errorAction = watchImageError(lazyNode, {
		fallbackSrc: '/images/default-ride.webp',
		onError: () => {
			errorCount += 1;
		}
	});
	assert.equal(errorCount, 0);

	const lazyAction = lazyImage(lazyNode);
	assert.equal(lazyNode.dataset.src, undefined);
	assert.equal(lazyNode.sizes, '50vw');
	assert.ok(lazyNode.srcset.includes('800w'));

	// Now simulate HTTP 502 error on the lazy-loaded image
	lazyNode.complete = true;
	lazyNode.naturalWidth = 0;
	lazyNode.dispatchError();

	assert.equal(errorCount, 1);
	assert.equal(lazyNode.src, '/images/default-ride.webp');
	assert.equal(lazyNode.srcset, '');
	assert.equal(lazyNode.sizes, '');

	lazyAction.destroy?.();
	errorAction.destroy();
});
