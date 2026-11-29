/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { clearNode } from '../../../../base/browser/dom.js';
import { normalizeAdeShortEngineId } from '../common/ade.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export type AdeUiGlyphKind =
	| 'whiteboard'
	| 'sliders'
	| 'chat'
	| 'external-link'
	| 'chevron-down'
	| 'status-ready'
	| 'status-ticket'
	| 'status-working'
	| 'status-standby'
	| 'search'
	| 'check'
	| 'sparkle'
	| 'server'
	| 'tag'
	| 'send'
	| 'stop'
	| 'dollar';

function el(
	doc: Document,
	tag: string,
	attrs: Readonly<Record<string, string | number>>,
): SVGElement {
	const node = doc.createElementNS(SVG_NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		node.setAttribute(k, String(v));
	}
	return node;
}

/**
 * TrustedTypes-safe, pixel-aligned inline SVG micro-glyph renderer for ADE Studio cards & popovers.
 * Guarantees crisp vector icons at @1x/@2x with zero reliance on external icon font loading.
 */
export function renderAdeUiGlyph(
	container: HTMLElement,
	kind: AdeUiGlyphKind,
	sizePx = 13,
): void {
	clearNode(container);
	const doc = container.ownerDocument;
	const svg = el(doc, 'svg', {
		viewBox: '0 0 16 16',
		width: sizePx,
		height: sizePx,
		fill: 'none',
		'aria-hidden': 'true',
		focusable: 'false',
	});
	svg.style.display = 'block';
	svg.style.flexShrink = '0';

	switch (kind) {
		case 'whiteboard': {
			svg.appendChild(el(doc, 'rect', {
				x: 2.25,
				y: 2.25,
				width: 11.5,
				height: 11.5,
				rx: 2.5,
				stroke: 'currentColor',
				'stroke-width': 1.45,
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M2.5 5.75H13.5M5.25 8.5H10.75M5.25 11H8.75',
				stroke: 'currentColor',
				'stroke-width': 1.4,
				'stroke-linecap': 'round',
			}));
			break;
		}
		case 'sliders': {
			svg.appendChild(el(doc, 'path', {
				d: 'M2.5 5.25H6.25M9.25 5.25H13.5M2.5 10.75H6.75M9.75 10.75H13.5',
				stroke: 'currentColor',
				'stroke-width': 1.45,
				'stroke-linecap': 'round',
			}));
			svg.appendChild(el(doc, 'circle', {
				cx: 7.75,
				cy: 5.25,
				r: 1.65,
				stroke: 'currentColor',
				'stroke-width': 1.45,
			}));
			svg.appendChild(el(doc, 'circle', {
				cx: 8.25,
				cy: 10.75,
				r: 1.65,
				stroke: 'currentColor',
				'stroke-width': 1.45,
			}));
			break;
		}
		case 'chat': {
			svg.appendChild(el(doc, 'path', {
				d: 'M3.5 3.25H12.5C13.19 3.25 13.75 3.81 13.75 4.5V10C13.75 10.69 13.19 11.25 12.5 11.25H7.2L4.15 13.45C3.78 13.72 3.25 13.45 3.25 13V11.25C2.69 11.12 2.25 10.61 2.25 10V4.5C2.25 3.81 2.81 3.25 3.5 3.25Z',
				stroke: 'currentColor',
				'stroke-width': 1.45,
				'stroke-linejoin': 'round',
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M5.5 6.5H10.5M5.5 8.75H8.5',
				stroke: 'currentColor',
				'stroke-width': 1.35,
				'stroke-linecap': 'round',
			}));
			break;
		}
		case 'external-link': {
			svg.appendChild(el(doc, 'path', {
				d: 'M9.5 2.75H13.25V6.5M13 3L7.5 8.5M6.75 3.75H4.25C3.42 3.75 2.75 4.42 2.75 5.25V11.75C2.75 12.58 3.42 13.25 4.25 13.25H10.75C11.58 13.25 12.25 12.58 12.25 11.75V9.25',
				stroke: 'currentColor',
				'stroke-width': 1.45,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'chevron-down': {
			svg.appendChild(el(doc, 'path', {
				d: 'M4.25 6.25L8 10L11.75 6.25',
				stroke: 'currentColor',
				'stroke-width': 1.65,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'status-ready': {
			svg.appendChild(el(doc, 'circle', {
				cx: 8,
				cy: 8,
				r: 5.75,
				stroke: 'currentColor',
				'stroke-width': 1.45,
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M5.5 8.15L7.15 9.8L10.65 6.3',
				stroke: 'currentColor',
				'stroke-width': 1.55,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'status-ticket': {
			svg.appendChild(el(doc, 'path', {
				d: 'M8 2.4L13.4 5.2L8 8L2.6 5.2L8 2.4Z',
				stroke: 'currentColor',
				'stroke-width': 1.45,
				'stroke-linejoin': 'round',
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M2.75 8.15L8 10.85L13.25 8.15M2.75 10.95L8 13.65L13.25 10.95',
				stroke: 'currentColor',
				'stroke-width': 1.45,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'status-working': {
			svg.classList.add('ade-ui-svg-spin');
			svg.appendChild(el(doc, 'circle', {
				cx: 8,
				cy: 8,
				r: 5.75,
				stroke: 'currentColor',
				'stroke-width': 1.5,
				opacity: 0.25,
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M8 2.25A5.75 5.75 0 0 1 13.75 8',
				stroke: 'currentColor',
				'stroke-width': 1.65,
				'stroke-linecap': 'round',
			}));
			break;
		}
		case 'status-standby': {
			svg.appendChild(el(doc, 'circle', {
				cx: 8,
				cy: 8,
				r: 5.25,
				stroke: 'currentColor',
				'stroke-width': 1.4,
				'stroke-dasharray': '2.4 2.1',
			}));
			break;
		}
		case 'search': {
			svg.appendChild(el(doc, 'circle', {
				cx: 7.25,
				cy: 7.25,
				r: 4.5,
				stroke: 'currentColor',
				'stroke-width': 1.5,
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M10.65 10.65L13.5 13.5',
				stroke: 'currentColor',
				'stroke-width': 1.55,
				'stroke-linecap': 'round',
			}));
			break;
		}
		case 'check': {
			svg.appendChild(el(doc, 'path', {
				d: 'M3.25 8.35L6.4 11.5L12.75 4.75',
				stroke: 'currentColor',
				'stroke-width': 1.75,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'sparkle': {
			svg.appendChild(el(doc, 'path', {
				d: 'M8 2.25L9.45 6.55L13.75 8L9.45 9.45L8 13.75L6.55 9.45L2.25 8L6.55 6.55L8 2.25Z',
				stroke: 'currentColor',
				'stroke-width': 1.4,
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'server': {
			svg.appendChild(el(doc, 'rect', {
				x: 2.25,
				y: 3,
				width: 11.5,
				height: 4.25,
				rx: 1.4,
				stroke: 'currentColor',
				'stroke-width': 1.4,
			}));
			svg.appendChild(el(doc, 'rect', {
				x: 2.25,
				y: 8.75,
				width: 11.5,
				height: 4.25,
				rx: 1.4,
				stroke: 'currentColor',
				'stroke-width': 1.4,
			}));
			svg.appendChild(el(doc, 'circle', {
				cx: 4.75,
				cy: 5.12,
				r: 0.75,
				fill: 'currentColor',
			}));
			svg.appendChild(el(doc, 'circle', {
				cx: 4.75,
				cy: 10.88,
				r: 0.75,
				fill: 'currentColor',
			}));
			break;
		}
		case 'tag': {
			svg.appendChild(el(doc, 'path', {
				d: 'M2.75 8.3V3.75C2.75 3.2 3.2 2.75 3.75 2.75H8.3L13.1 7.55C13.5 7.95 13.5 8.6 13.1 9L9 13.1C8.6 13.5 7.95 13.5 7.55 13.1L2.75 8.3Z',
				stroke: 'currentColor',
				'stroke-width': 1.4,
				'stroke-linejoin': 'round',
			}));
			svg.appendChild(el(doc, 'circle', {
				cx: 5.65,
				cy: 5.65,
				r: 1,
				fill: 'currentColor',
			}));
			break;
		}
		case 'send': {
			svg.appendChild(el(doc, 'path', {
				d: 'M12.75 3.5V8.75C12.75 9.85 11.85 10.75 10.75 10.75H3.75',
				stroke: 'currentColor',
				'stroke-width': 1.55,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M6.5 8L3.5 10.75L6.5 13.5',
				stroke: 'currentColor',
				'stroke-width': 1.55,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'stop': {
			svg.appendChild(el(doc, 'rect', {
				x: 4,
				y: 4,
				width: 8,
				height: 8,
				rx: 1.6,
				fill: 'currentColor',
			}));
			break;
		}
		case 'dollar': {
			svg.appendChild(el(doc, 'circle', {
				cx: 8,
				cy: 8,
				r: 6.25,
				stroke: 'currentColor',
				'stroke-width': 1.35,
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M8 4.1V11.9',
				stroke: 'currentColor',
				'stroke-width': 1.25,
				'stroke-linecap': 'round',
			}));
			svg.appendChild(el(doc, 'path', {
				d: 'M10.1 6.1C10.1 5.35 9.18 4.9 8 4.9C6.82 4.9 5.95 5.42 5.95 6.2C5.95 7.05 6.9 7.38 8 7.65C9.15 7.92 10.15 8.3 10.15 9.25C10.15 10.15 9.22 10.7 8 10.7C6.75 10.7 5.9 10.18 5.9 9.38',
				stroke: 'currentColor',
				'stroke-width': 1.25,
				'stroke-linecap': 'round',
			}));
			break;
		}
	}

	container.appendChild(svg);
}

/**
 * Renders a crisp 13x13 vector brand emblem for each of the 8 coding engines whenever
 * extension URI icons are unavailable (e.g. cold startup or standalone canvas host).
 */
export function renderAdeEngineFallbackSvg(
	container: HTMLElement,
	rawEngineId?: string,
	sizePx = 13,
): void {
	clearNode(container);
	const doc = container.ownerDocument;
	const short = normalizeAdeShortEngineId(rawEngineId || 'claude');
	const svg = el(doc, 'svg', {
		viewBox: '0 0 16 16',
		width: sizePx,
		height: sizePx,
		fill: 'none',
		'aria-hidden': 'true',
		focusable: 'false',
	});
	svg.style.display = 'block';
	svg.style.flexShrink = '0';

	switch (short) {
		case 'claude': {
			// Warm terracotta 8-ray spark
			svg.appendChild(el(doc, 'path', {
				class: 'ade-engine-fb-claude',
				d: 'M8 2V14M2 8H14M3.75 3.75L12.25 12.25M12.25 3.75L3.75 12.25',
				stroke: '#d97757',
				'stroke-width': 1.7,
				'stroke-linecap': 'round',
			}));
			break;
		}
		case 'codex': {
			// Crisp emerald terminal prompt `>_`
			svg.appendChild(el(doc, 'rect', {
				class: 'ade-engine-fb-codex',
				x: 2,
				y: 2.5,
				width: 12,
				height: 11,
				rx: 2.4,
				stroke: '#10b981',
				'stroke-width': 1.45,
			}));
			svg.appendChild(el(doc, 'path', {
				class: 'ade-engine-fb-codex',
				d: 'M4.75 6L7.25 8L4.75 10M8.5 10H11.25',
				stroke: '#10b981',
				'stroke-width': 1.5,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'pi': {
			// Architectural Indigo Pi emblem
			svg.appendChild(el(doc, 'path', {
				class: 'ade-engine-fb-pi',
				d: 'M3.25 5H12.75M6.25 5V12.25M10.25 5V11C10.25 11.85 10.8 12.35 11.65 12.35',
				stroke: '#818cf8',
				'stroke-width': 1.65,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'antigravity': {
			// Sky-blue orbital ring + core
			svg.appendChild(el(doc, 'circle', {
				class: 'ade-engine-fb-antigravity-fill',
				cx: 8,
				cy: 8,
				r: 2.15,
				fill: '#38bdf8',
			}));
			svg.appendChild(el(doc, 'ellipse', {
				class: 'ade-engine-fb-antigravity-stroke',
				cx: 8,
				cy: 8,
				rx: 6,
				ry: 2.85,
				transform: 'rotate(-28 8 8)',
				stroke: '#38bdf8',
				'stroke-width': 1.45,
			}));
			break;
		}
		case 'kilo': {
			// Amber lightning bolt
			svg.appendChild(el(doc, 'path', {
				class: 'ade-engine-fb-kilo',
				d: 'M8.85 2.25L3.75 8.75H7.75L7.15 13.75L12.25 7.25H8.25L8.85 2.25Z',
				stroke: '#f59e0b',
				'stroke-width': 1.45,
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'opencode': {
			// Cyan code brackets
			svg.appendChild(el(doc, 'path', {
				class: 'ade-engine-fb-opencode',
				d: 'M5.5 4.5L2.25 8L5.5 11.5M10.5 4.5L13.75 8L10.5 11.5',
				stroke: '#22d3ee',
				'stroke-width': 1.55,
				'stroke-linecap': 'round',
				'stroke-linejoin': 'round',
			}));
			break;
		}
		case 'dsh': {
			// Deep blue diamond wave
			svg.appendChild(el(doc, 'path', {
				class: 'ade-engine-fb-dsh-stroke',
				d: 'M8 2.25L13.5 8L8 13.75L2.5 8L8 2.25Z',
				stroke: '#60a5fa',
				'stroke-width': 1.5,
				'stroke-linejoin': 'round',
			}));
			svg.appendChild(el(doc, 'circle', {
				class: 'ade-engine-fb-dsh-fill',
				cx: 8,
				cy: 8,
				r: 1.75,
				fill: '#60a5fa',
			}));
			break;
		}
		default: {
			// Cline / generic violet prism
			svg.appendChild(el(doc, 'polygon', {
				class: 'ade-engine-fb-default',
				points: '8,2.4 13.4,12.6 2.6,12.6',
				stroke: '#a78bfa',
				'stroke-width': 1.5,
				'stroke-linejoin': 'round',
			}));
			break;
		}
	}

	container.appendChild(svg);
}
