// GIT_COMMIT is baked into the Farin runtime image (ops/farin/Dockerfile). Expose it only
// when it is a full commit SHA so "unknown" or malformed values never reach clients.
const readRevision = () => {
	const value = (process.env.GIT_COMMIT ?? '').trim().toLowerCase();
	return /^[0-9a-f]{40}$/.test(value) ? value : null;
};

export const GET = async ({ url }) =>
	new Response(
		JSON.stringify({
			ok: true,
			service: '3fp-road-id',
			origin: url.origin,
			revision: readRevision(),
			timestamp: new Date().toISOString()
		}),
		{
			status: 200,
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'cache-control': 'no-store'
			}
		}
	);
