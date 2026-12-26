/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { addDisposableListener, EventHelper, EventType } from '../../../../base/browser/dom.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import type { SessionPlacement } from './adeSessionTree.js';

// Both ADE lists use pointer movement inside the view. A session URI must never
// become a file drag, terminal paste or editor drop.
export function bindSessionDrag(
	store: DisposableStore,
	host: HTMLElement,
	list: { scrollTop: number },
	placement: (source: string, row: HTMLElement, fraction: number) => SessionPlacement | undefined,
	move: (source: string, target: HTMLElement, position: SessionPlacement) => void,
): void {
	const drag = store.add(new MutableDisposable<DisposableStore>());
	let dragged = false;
	store.add(addDisposableListener(host, EventType.CLICK, e => {
		if (dragged && e.detail) { EventHelper.stop(e, true); }
	}, true));
	store.add(addDisposableListener(host, EventType.POINTER_DOWN, down => {
		dragged = false;
		if (down.button !== 0 || !(down.target instanceof Element) || down.target.closest('button,input')) { return; }
		const row = down.target.closest<HTMLElement>('[data-session-key]');
		const key = row?.dataset.sessionKey;
		if (!row || !key) { return; }

		const listeners = drag.value = new DisposableStore();
		const doc = host.ownerDocument;
		let target: HTMLElement | undefined;
		let position: SessionPlacement | undefined;
		const clear = () => target?.classList.remove('ade-before', 'ade-after', 'ade-inside');
		const finish = () => {
			clear();
			row.classList.remove('ade-dragging');
			drag.clear();
		};
		const update = (event: PointerEvent) => {
			if (event.pointerId !== down.pointerId) { return; }
			if (!dragged && Math.abs(event.clientY - down.clientY) < 5) { return; }
			dragged = true;
			row.classList.add('ade-dragging');
			clear();
			if (event.type === 'pointermove') {
				const bounds = host.getBoundingClientRect();
				if (event.clientY < bounds.top + 18) { list.scrollTop -= 12; }
				if (event.clientY > bounds.bottom - 18) { list.scrollTop += 12; }
			}
			const hit = doc.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-session-key],[data-folder-uri]');
			target = hit && host.contains(hit) && hit.dataset.sessionKey !== key ? hit : undefined;
			if (target) {
				const rect = target.getBoundingClientRect();
				position = placement(key, target, (event.clientY - rect.top) / rect.height);
				if (position) { target.classList.add('ade-' + position); }
			}
		};
		listeners.add(addDisposableListener(doc, EventType.POINTER_MOVE, update, true));
		listeners.add(addDisposableListener(doc, EventType.POINTER_UP, event => {
			if (event.pointerId !== down.pointerId) { return; }
			update(event);
			finish();
			if (dragged && target && position) { move(key, target, position); }
		}, true));
		listeners.add(addDisposableListener(doc, 'pointercancel', finish, true));
		listeners.add(addDisposableListener(doc.defaultView!, 'blur', finish));
	}, true));
}
