import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import {
	clearSessionAccessToken,
	readSessionAccessToken,
	writeSessionAccessToken
} from '../server/sessionCookie.js';

test('Chromium sends and clears an ML-DSA-sized session across multiple cookies', async () => {
	const { privateKey } = generateKeyPairSync('ml-dsa-65');
	const data = `${Buffer.from('{"alg":"test-only"}').toString('base64url')}.${Buffer.from(
		JSON.stringify({ padding: 'x'.repeat(1200) })
	).toString('base64url')}`;
	const token = `${data}.${sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
	const maxToken = 'a'.repeat(8168);
	const sourceFiles = new Map(
		['sessionReconciliation.js', 'accessToken.js', 'navigation.js'].map((name) => [
			`/${name}`,
			readFileSync(new URL(name, import.meta.url), 'utf8')
		])
	);
	const server = createServer((req, res) => {
		const source = sourceFiles.get(req.url ?? '');
		if (source) {
			res.writeHead(200, { 'content-type': 'text/javascript' });
			res.end(source);
			return;
		}
		const incoming = new Map(
			String(req.headers.cookie || '')
				.split('; ')
				.filter(Boolean)
				.map((part) => {
					const separator = part.indexOf('=');
					return [part.slice(0, separator), decodeURIComponent(part.slice(separator + 1))];
				})
		);
		const outgoing = [];
		const cookies = /** @type {any} */ ({
			get: (name) => incoming.get(name),
			set(name, value, options) {
				outgoing.push(
					`${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${options.maxAge}`
				);
			},
			delete(name) {
				outgoing.push(`${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
			}
		});
		if (req.url === '/set' || req.url === '/set-max') {
			writeSessionAccessToken(cookies, req.url === '/set' ? token : maxToken, {
				httpOnly: true,
				secure: false,
				sameSite: 'lax',
				path: '/',
				maxAge: 3600
			});
		} else if (req.url === '/clear') {
			clearSessionAccessToken(cookies);
		} else if (req.url === '/check' || req.url === '/check-max') {
			const expected = req.url === '/check' ? token : maxToken;
			res.statusCode = readSessionAccessToken(cookies) === expected ? 200 : 401;
		}
		if (outgoing.length) res.setHeader('Set-Cookie', outgoing);
		res.end('ok');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const baseUrl = `http://127.0.0.1:${address.port}`;
	let browser;
	try {
		browser = await chromium.launch({ headless: true });
		const context = await browser.newContext();
		const page = await context.newPage();
		assert.equal((await page.goto(`${baseUrl}/set`))?.status(), 200);
		const stored = await context.cookies(baseUrl);
		assert.equal(stored.filter(({ name }) => name.startsWith('sb_session')).length, 3);
		assert.ok(stored.every((cookie) => cookie.httpOnly));
		assert.equal((await page.goto(`${baseUrl}/check`))?.status(), 200);
		assert.equal((await page.goto(`${baseUrl}/clear`))?.status(), 200);
		assert.equal((await context.cookies(baseUrl)).length, 0);
		assert.equal((await page.goto(`${baseUrl}/check`))?.status(), 401);
		assert.equal((await page.goto(`${baseUrl}/set-max`))?.status(), 200);
		assert.equal((await context.cookies(baseUrl)).length, 3);
		assert.equal((await page.goto(`${baseUrl}/check-max`))?.status(), 200);
		assert.equal((await page.goto(`${baseUrl}/clear`))?.status(), 200);
		assert.equal((await context.cookies(baseUrl)).length, 0);

		const logout = await page.evaluate(async () => {
			const moduleUrl = new URL('/sessionReconciliation.js', location.href).href;
			const { createSessionCookieCoordinator } = await import(moduleUrl);
			const coordinator = createSessionCookieCoordinator({
				locks: null,
				BroadcastChannelImpl: null,
				windowObj: null
			});
			const tokens = Array.from({ length: 8 }, (_, index) => `${index}.${'z'.repeat(6000)}`);
			let releasePost = () => {};
			const postGate = new Promise((resolve) => {
				releasePost = () => resolve(undefined);
			});
			let body = '';
			const fakeFetch = async (_url, options = {}) => {
				if (options.method === 'POST') await postGate;
				else body = String(options.body);
				return new Response('{}', {
					status: 200,
					headers: { 'x-3fp-logout-digests': 'sha256-v1' }
				});
			};
			const pending = tokens.map((access_token) =>
				coordinator.sync({ access_token }, fakeFetch, true)
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const result = coordinator.sync(null, fakeFetch, true, { broadcast: false });
			releasePost();
			await Promise.all(pending);
			const outcome = await result;
			coordinator.close();
			return { outcome, body };
		});
		assert.equal(logout.outcome.ok, true);
		assert.ok(Buffer.byteLength(logout.body) < 64 * 1024);
		const parsed = JSON.parse(logout.body);
		const expectedDigests = Array.from({ length: 8 }, (_, index) =>
			createHash('sha256')
				.update(`${index}.${'z'.repeat(6000)}`)
				.digest('hex')
		);
		assert.deepEqual(parsed.access_token_digests, expectedDigests);
		assert.deepEqual(parsed.only_if_access_token_digests, expectedDigests);
	} finally {
		await browser?.close();
		await new Promise((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve(undefined)))
		);
	}
});
