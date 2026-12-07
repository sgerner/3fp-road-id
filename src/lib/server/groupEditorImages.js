export function parseGroupEditorImageDataUrl(dataUrl) {
	if (!dataUrl || typeof dataUrl !== 'string') return null;
	const match = dataUrl.match(/^data:(.+);base64,(.*)$/);
	if (!match) return null;
	const [, mime, base64] = match;
	try {
		return { mime, buffer: Buffer.from(base64, 'base64') };
	} catch {
		return null;
	}
}
