import { getChildren, textContent } from 'domutils';
import { ElementType } from 'htmlparser2';

/** @typedef {Parameters<typeof textContent>[0]} HtmlNodeInput */

/**
 * Extract plain text from an htmlparser2 DOM node or node array,
 * matching `textContent` while returning `\n` for `<br>` elements
 * without mutating the parsed DOM tree.
 *
 * @param {HtmlNodeInput | null | undefined} [node]
 * @returns {string}
 */
export function getHtmlNodeText(node) {
	if (!node) return '';
	if (Array.isArray(node)) {
		return node.map((item) => getHtmlNodeText(item)).join('');
	}
	if (node.type === ElementType.Comment) {
		return '';
	}
	if (node.type === ElementType.Tag && node.name.toLowerCase() === 'br') {
		return '\n';
	}
	const children = getChildren(node);
	if (children.length > 0) {
		return children.map((child) => getHtmlNodeText(child)).join('');
	}
	return textContent(node);
}
