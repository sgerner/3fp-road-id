import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { render } from 'dom-serializer';
import { findAll, getChildren } from 'domutils';
import { parseDocument } from 'htmlparser2';
import sanitizeHtml from 'sanitize-html';
import { getHtmlNodeText } from '#lib/server/domText.js';

const safetyReport = JSON.parse(
	readFileSync(new URL('../content/safetyReport.json', import.meta.url), 'utf8')
);

test('getHtmlNodeText preserves <br> newlines without mutating serialized nodes', () => {
	const document = parseDocument('<p>Slow down<br>and <strong>wait<br />behind</strong></p>');
	const paragraph = document.children[0];

	assert.equal(getHtmlNodeText(paragraph), 'Slow down\nand wait\nbehind');
	assert.equal(getHtmlNodeText(paragraph).replace(/\s+/g, ' ').trim(), 'Slow down and wait behind');
	assert.equal(render(document), '<p>Slow down<br>and <strong>wait<br>behind</strong></p>');
	assert.equal(render(getChildren(paragraph)), 'Slow down<br>and <strong>wait<br>behind</strong>');

	const xmlDoc = parseDocument('<p>Line one<BR/>Line two</p>', { xmlMode: true });
	assert.equal(getHtmlNodeText(xmlDoc), 'Line one\nLine two');
});

test('getHtmlNodeText ignores comments and directives across Document roots and node arrays', () => {
	const document = parseDocument(
		'<!DOCTYPE html><!-- top comment --><div>Alpha<!-- hidden --><span> beta</span><br>gamma</div>'
	);

	assert.equal(getHtmlNodeText(document), 'Alpha beta\ngamma');
	assert.equal(getHtmlNodeText(document.children), 'Alpha beta\ngamma');
	assert.equal(getHtmlNodeText(parseDocument('<!-- only comment -->')), '');
	assert.equal(getHtmlNodeText([]), '');
	assert.equal(render([]), '');
	assert.equal(getHtmlNodeText(null), '');
	assert.equal(getHtmlNodeText(undefined), '');
});

test('getHtmlNodeText and dom-serializer render match all compiled safetyReport sections', () => {
	const allowedTags = [
		'h2',
		'h3',
		'h4',
		'p',
		'div',
		'strong',
		'em',
		'ul',
		'ol',
		'li',
		'a',
		'figure',
		'figcaption',
		'img',
		'table',
		'thead',
		'tbody',
		'tr',
		'th',
		'td',
		'br',
		'span',
		'small'
	];

	assert.equal(safetyReport.sections.length, 15);
	for (const section of safetyReport.sections) {
		const parsed = parseDocument(section.html);
		const sanitizedHtml = sanitizeHtml(render(parsed.children), {
			allowedTags,
			allowedAttributes: {
				'*': ['id', 'class'],
				a: ['href'],
				img: ['src', 'alt'],
				th: ['scope'],
				td: ['colspan', 'rowspan']
			},
			allowedSchemes: ['http', 'https', 'mailto'],
			allowProtocolRelative: false
		});
		assert.equal(sanitizedHtml, section.html, section.id);

		const plainText = parsed.children
			.map((node) => getHtmlNodeText(node))
			.join(' ')
			.replace(/\s+/g, ' ')
			.trim();
		assert.equal(plainText, section.plainText, section.id);

		const takeaways = parsed.children.flatMap((node) =>
			node.type === 'tag' && node.attribs?.class === 'lead'
				? findAll((el) => el.name === 'li', node.children).map((li) =>
						getHtmlNodeText(li).replace(/\s+/g, ' ').trim()
					)
				: []
		);
		assert.deepEqual(takeaways, section.takeaways, section.id);
	}
});
