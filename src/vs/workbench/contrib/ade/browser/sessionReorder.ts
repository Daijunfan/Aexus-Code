/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, EventHelper, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';

// The virtual list recycles rows, so keep the gesture in list coordinates.
// Moving the DOM element under the pointer must not change the drop target.
export function bindSessionReorder(
	store: DisposableStore, host: HTMLElement, list: { scrollTop: number; readonly scrollHeight: number; readonly renderHeight: number },
	height: number, keys: () => readonly string[], move: (source: string, target: string, after: boolean) => void,
	setDragging: (active: boolean) => void,
): void {
	const doc = host.ownerDocument;
	const win = getWindow(host);
	const gesture = store.add(new MutableDisposable<DisposableStore>());
	const visible = () => {
		const out: HTMLElement[] = [];
		const walk = (root: Element) => {
			for (let i = 0; i < root.children.length; i++) {
				const child = root.children[i];
				if (isHTMLElement(child) && child.classList.contains('monaco-list-row')) {
					out.push(child);
				}
				walk(child);
			}
		};
		walk(host);
		return out;
	};
	let dragged = false;

	store.add(addDisposableListener(host, EventType.CLICK, e => {
		if (dragged && e.detail) { EventHelper.stop(e, true); }
	}, true));
	store.add(addDisposableListener(host, EventType.POINTER_DOWN, down => {
		if (down.button !== 0 || (down.isTrusted && !down.isPrimary) || !(down.target instanceof Element)) { return; }
		dragged = false;
		if (down.target.closest('button, input')) { return; }
		const row = down.target.closest<HTMLElement>('[data-session-key]');
		const source = row?.dataset.sessionKey;
		if (!row || !source) { return; }
		const items = keys();
		const from = items.indexOf(source);
		if (from < 0 || items.length < 2) { return; }
		const offset = down.clientY - row.getBoundingClientRect().top;
		const listeners = gesture.value = new DisposableStore();
		let preview: HTMLElement | undefined;
		let frame = 0;
		let pointer = down;
		let to = from;
		let lastTime = 0;
		const render = (now: number) => {
			frame = 0;
			if (!preview) { return; }
			const bounds = host.getBoundingClientRect();
			const y = pointer.clientY - bounds.top;
			const top = Math.max(0, Math.min(y - offset, bounds.height - height));
			preview.style.transform = 'translateY(' + top + 'px)';
			const speed = Math.min(1, Math.max(-1, (Math.min(0, y - 32) + Math.max(0, y - bounds.height + 32)) / 32));
			const scroll = list.scrollTop;
			if (speed) {
				const delta = Math.min(32, now - lastTime) * speed * 0.65;
				list.scrollTop = Math.max(0, Math.min(scroll + delta, list.scrollHeight - list.renderHeight));
			}
			lastTime = now;
			to = Math.max(0, Math.min(items.length - 1, Math.round((top + list.scrollTop) / height)));
			for (const el of visible()) {
				const i = Number(el.dataset.index);
				el.classList.toggle('ade-lifted', i === from);
				el.classList.toggle('ade-slide-up', i > from && i <= to);
				el.classList.toggle('ade-slide-down', i < from && i >= to);
			}
			if (scroll !== list.scrollTop) { frame = win.requestAnimationFrame(render); }
		};

		listeners.add(toDisposable(() => {
			if (frame) { win.cancelAnimationFrame(frame); }
			if (!preview) { return; }
			preview.remove();
			host.classList.remove('is-reordering');
			for (const el of visible()) { el.classList.remove('ade-lifted', 'ade-slide-up', 'ade-slide-down'); }
			setDragging(false);
		}));
		const finish = (commit: boolean) => {
			if (!preview) { gesture.clear(); return; }
			// Capture current positions mid-transition. Let the real rows settle
			// from those positions even when the virtual list swaps DOM nodes.
			const positions = new Map<string, number>();
			if (!win.matchMedia('(prefers-reduced-motion: reduce)').matches && !host.closest('.monaco-reduce-motion, .reduce-motion')) {
				for (const el of visible()) {
					const key = items[Number(el.dataset.index)];
					positions.set(key, el.getBoundingClientRect().top);
				}
				positions.set(source, preview.getBoundingClientRect().top);
			}
			gesture.clear();
			if (commit && to !== from) { move(source, items[to], to > from); }
			for (const el of visible()) {
				const key = keys()[Number(el.dataset.index)];
				const old = positions.get(key);
				if (old === undefined) { continue; }
				const dy = old - el.getBoundingClientRect().top;
				if (Math.abs(dy) < 0.5) { continue; }
				el.animate([{ translate: '0 ' + dy + 'px', zIndex: key === source ? 4 : 1 }, { translate: '0 0', zIndex: 1 }],
					{ duration: 155, easing: 'cubic-bezier(.2,.8,.2,1)' });
			}
		};

		listeners.add(addDisposableListener(doc, EventType.POINTER_MOVE, e => {
			if (e.pointerId !== down.pointerId) { return; }
			if (!preview) {
				if (Math.abs(e.clientY - down.clientY) < 5) { return; }
				if (keys()[from] !== source || !row.isConnected) { gesture.clear(); return; }
				dragged = true;
				setDragging(true);
				preview = row.cloneNode(true) as HTMLElement;
				delete preview.dataset.sessionKey;
				preview.classList.add('ade-reorder-preview');
				preview.inert = true;
				host.appendChild(preview);
				host.classList.add('is-reordering');
				lastTime = win.performance.now();
			}
			e.preventDefault();
			pointer = e;
			if (!frame) { frame = win.requestAnimationFrame(render); }
		}, true));
		listeners.add(addDisposableListener(doc, EventType.POINTER_UP, e => {
			if (e.pointerId !== down.pointerId) { return; }
			if (!preview) { gesture.clear(); return; }
			if (frame) { win.cancelAnimationFrame(frame); }
			pointer = e;
			render(win.performance.now());
			const rect = host.getBoundingClientRect();
			finish(e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom);
		}, true));
		listeners.add(addDisposableListener(doc, EventType.KEY_DOWN, e => {
			if (e.key === 'Escape' && preview) { EventHelper.stop(e, true); finish(false); }
		}, true));
		listeners.add(addDisposableListener(doc, 'pointercancel', () => finish(false), true));
		listeners.add(addDisposableListener(win, 'blur', () => finish(false)));
	}, true));
}
