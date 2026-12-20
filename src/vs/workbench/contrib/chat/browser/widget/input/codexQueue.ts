import { $, append } from '../../../../../../base/browser/dom.js';
import { toAction } from '../../../../../../base/common/actions.js';
import { Disposable, toDisposable } from '../../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../../nls.js';
import { IContextMenuService } from '../../../../../../platform/contextview/browser/contextView.js';
import { IChatService } from '../../../common/chatService/chatService.js';
import { IChatModel, IChatPendingRequest } from '../../../common/model/chatModel.js';

/** Keep Codex follow-ups next to the composer while the user scrolls through the transcript. */
export class CodexQueue extends Disposable {
	private readonly root = $('.codex-queue', { role: 'list', 'aria-label': localize('codexQueue', "Queued messages") });
	private readonly rows = new Map<string, HTMLElement>();

	constructor(
		toolbar: HTMLElement,
		private readonly model: IChatModel,
		@IChatService private readonly chat: IChatService,
		@IContextMenuService private readonly menus: IContextMenuService,
	) {
		super();
		toolbar.before(this.root);
		this._register(toDisposable(() => this.root.remove()));
		this._register(model.onDidChangePendingRequests(() => this.render()));
		this.render();
	}

	private render(): void {
		const pending = this.model.getPendingRequests().filter(p => !p.request.isSystemInitiated && !p.request.isRequestHiddenFromTranscript);
		const ids = new Set(pending.map(p => p.request.id));
		for (const [id, row] of this.rows) {
			if (!ids.has(id)) {
				row.remove();
				this.rows.delete(id);
			}
		}
		for (const [index, entry] of pending.entries()) {
			const { id } = entry.request;
			let row = this.rows.get(id);
			if (!row || row.dataset.version !== String(entry.request.version)) {
				row?.remove();
				row = this.createRow(entry);
				row.dataset.version = String(entry.request.version);
				this.rows.set(id, row);
			}
			if (this.root.children[index] !== row) {
				this.root.insertBefore(row, this.root.children[index] ?? null);
			}
		}
	}

	private move(source: string, target: string): void {
		const requests = this.model.getPendingRequests().map(item => ({ requestId: item.request.id, kind: item.kind }));
		const from = requests.findIndex(item => item.requestId === source);
		const to = requests.findIndex(item => item.requestId === target);
		if (from < 0 || to < 0 || from === to) { return; }
		requests.splice(to, 0, requests.splice(from, 1)[0]);
		this.chat.setPendingRequests(this.model.sessionResource, requests);
	}

	private createRow(entry: IChatPendingRequest): HTMLElement {
		const { request } = entry;
		const resource = this.model.sessionResource;
		const row = $('.codex-queue-row', { role: 'listitem', 'data-pending-request-id': request.id });
		const grip = append(row, $('span.codicon.codicon-gripper.codex-queue-grip', {
			title: localize('moveQueued', 'Drag to reorder'), 'aria-hidden': 'true',
		}));
		grip.onpointerdown = e => {
			if (e.button !== 0) { return; }
			e.preventDefault();
			grip.setPointerCapture(e.pointerId);
			let target: HTMLElement | undefined;
			const track = (event: PointerEvent) => {
				const bounds = this.root.getBoundingClientRect();
				if (event.clientY < bounds.top + 10) { this.root.scrollTop -= 12; }
				if (event.clientY > bounds.bottom - 10) { this.root.scrollTop += 12; }
				target?.classList.remove('drop-before', 'drop-after');
				const hit = row.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.codex-queue-row');
				target = hit && hit !== row && hit.parentElement === this.root ? hit : undefined;
				if (target) { target.classList.add(target.offsetTop < row.offsetTop ? 'drop-before' : 'drop-after'); }
			};
			grip.onpointermove = track;
			grip.onpointerup = event => {
				track(event);
				const key = target?.dataset.pendingRequestId;
				if (key) { this.move(request.id, key); }
			};
			grip.onlostpointercapture = () => {
				target?.classList.remove('drop-before', 'drop-after');
				grip.onpointermove = grip.onpointerup = null;
			};
		};

		const action = (name: string, label: string) => append(row,
			$<HTMLButtonElement>('button.' + name, { type: 'button', title: label, 'aria-label': label }));
		const files = request.variableData.variables.filter(v => v.kind === 'file' || v.kind === 'image' || v.kind === 'sessionReference');
		const file = files[0];
		if (file?.kind === 'image' && file.value instanceof Uint8Array) {
			const image = append(row, $<HTMLImageElement>('img', { alt: file.name, width: 22, height: 22, draggable: false }));
			const url = URL.createObjectURL(new Blob([file.value as Uint8Array<ArrayBuffer>], { type: file.mimeType }));
			image.onload = image.onerror = () => URL.revokeObjectURL(url);
			image.src = url;
		} else if (file) {
			append(row, $('span.codicon.codicon-attach', { title: files.map(f => f.name).join('\n') }));
		}
		const text = request.message.text || files.map(f => f.name).join(', ');
		const preview = action('codex-queue-preview', text);
		preview.textContent = text;
		preview.setAttribute('aria-expanded', 'false');
		preview.onclick = () => preview.setAttribute('aria-expanded', String(row.classList.toggle('expanded')));
		const steer = action('chat-codex-steer', localize('codexSteerHint', "Send to the current turn without stopping it"));
		steer.textContent = localize('codexSteer', "Steer");
		steer.setAttribute('aria-label', steer.textContent);
		steer.onclick = async () => {
			row.setAttribute('aria-busy', 'true');
			steer.disabled = true;
			steer.textContent = localize('codexSteering', 'Steering…');
			try {
				await this.chat.sendPendingRequestImmediately(resource, request.id);
			} finally {
				row.removeAttribute('aria-busy');
				steer.disabled = false;
				steer.textContent = localize('codexSteer', 'Steer');
			}
		};
		const remove = action('codicon.codicon-close', localize('removeQueued', "Delete queued message"));
		remove.onclick = () => this.chat.removePendingRequest(resource, request.id);
		const more = action('codicon.codicon-ellipsis', localize('queueActions', "Queued message actions"));
		more.setAttribute('aria-haspopup', 'menu');
		more.onclick = () => this.menus.showContextMenu({
			getAnchor: () => more,
			getActions: () => [toAction({
				id: 'codex.editPending', label: localize('editQueued', "Edit message"),
				run: () => {
					const field = $<HTMLTextAreaElement>('textarea.codex-queue-edit', { rows: 2, 'aria-label': localize('editQueued', "Edit message") });
					field.value = request.message.text;
					field.title = localize('codexQueueEditTip', 'Enter to save, Escape to cancel');
					preview.replaceWith(field);
					const restore = () => {
						field.onblur = null;
						field.replaceWith(preview);
						preview.focus();
					};
					field.onkeydown = e => {
						e.stopPropagation();
						if (e.isComposing) { return; }
						if (e.key === 'Escape') { e.preventDefault(); restore(); }
						if (e.key === 'Enter' && !e.shiftKey && field.value.trim()) {
							e.preventDefault();
							const value = field.value;
							restore();
							this.chat.editPendingRequest(resource, request.id, value);
						}
					};
					field.onblur = () => field.replaceWith(preview);
					field.focus();
					field.select();
				},
			})],
		});
		return row;
	}
}
