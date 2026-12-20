/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { clearNode } from '../../../../base/browser/dom.js';
import { normalizeAdeShortEngineId } from '../common/ade.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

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

export function renderSessionTrashIcon(button: HTMLElement): void {
	const doc = button.ownerDocument;
	const svg = el(doc, 'svg', {
		viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
		'stroke-width': 1.25, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
		'aria-hidden': 'true', 'pointer-events': 'none',
	});
	svg.appendChild(el(doc, 'path', {
		d: 'M2.5 4.5h11 M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5 M3.6 4.5l.8 8A1.7 1.7 0 0 0 6.1 14h3.8a1.7 1.7 0 0 0 1.7-1.5l.8-8 M6.6 7.1l.2 4.2 M9.4 7.1l-.2 4.2',
	}));
	button.appendChild(svg);
}

/**
 * Renders a crisp 13x13 vector brand emblem for each of the 8 coding engines whenever
 * extension URI icons are unavailable.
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
