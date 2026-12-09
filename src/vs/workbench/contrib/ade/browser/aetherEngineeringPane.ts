import { Dimension } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IWebviewElement, IWebviewService } from '../../webview/browser/webview.js';
import type { AdeEngineeringEditorInput } from './adeEngineeringEditorPane.js';
import { IAetherWorkbench } from './aetherWorkbench.js';
import { bindWorkbench, record } from './hostBridge.js';
import { relayHtml } from './webviewRelay.js';

/** Mount at the existing pane descriptor; keep the existing Engineering EditorInput and v2 serializer. */
export class AetherEngineeringPane extends EditorPane {
	static readonly ID = 'workbench.editor.adeEngineering';
	private readonly mounted = this._register(new DisposableStore());
	private generation = 0;
	private element?: HTMLElement;
	private frame?: IWebviewElement;
	constructor(group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService, @IThemeService theme: IThemeService, @IStorageService storage: IStorageService,
		@IWebviewService private readonly webviews: IWebviewService, @IAetherWorkbench private readonly aether: IAetherWorkbench) {
		super(AetherEngineeringPane.ID, group, telemetry, theme, storage);
	}
	protected override createEditor(parent: HTMLElement): void {
		const root = parent.ownerDocument.createElement('div');
		root.style.cssText = 'width:100%;height:100%;position:relative;overflow:hidden';
		parent.appendChild(root);
		this.element = root;
		this._register(toDisposable(() => root.remove()));
	}
	override async setInput(input: AdeEngineeringEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		const version = ++this.generation;
		this.mounted.clear(); this.frame = undefined;
		await super.setInput(input, options, context, token);
		const parent = this.element;
		if (!parent || version !== this.generation || token.isCancellationRequested) { return; }
		const status = parent.ownerDocument.createElement('p');
		status.setAttribute('role', 'status'); status.textContent = '正在连接以太…'; parent.replaceChildren(status);
		try {
			const {endpoint,projectId} = await this.aether.connect(input.projectId);
			if (version !== this.generation || token.isCancellationRequested) { return; }
			const frame = this.mounted.add(this.webviews.createWebviewElement({ title: input.getName(), providedViewType: 'aether.engineering',
				options:{disableServiceWorker:true}, contentOptions:{allowScripts:true, allowForms:false, localResourceRoots:[], enableCommandUris:false}, extension:undefined }));
			this.frame = frame;
			const channel = generateUuid(), scriptNonce = generateUuid();
			const inbound = this.mounted.add(new Emitter<unknown>());
			const binding = this.mounted.add(new MutableDisposable());
			const bind = () => bindWorkbench({
				post: payload => { void frame.postMessage({channel,payload}).catch(() => {}); },
				listen: cb => inbound.event(cb)
			}, this.aether.host(endpoint), endpoint, projectId);
			binding.value = bind();
			this.mounted.add(frame.onMessage(e => {
				const m = record(e.message);
				if (m.channel !== channel) { return; }
				if (m.reset === true) { binding.clear(); binding.value = bind(); }
				else { inbound.fire(m.payload); }
			}));
			status.remove();
			frame.mountTo(parent, this.window);
			frame.setHtml(relayHtml(endpoint, projectId, channel, scriptNonce));
		} catch (e) {
			if (version === this.generation && !token.isCancellationRequested) {
				this.mounted.clear(); this.frame = undefined;
				status.setAttribute('role','alert'); status.textContent = '无法打开以太。' + (e instanceof Error ? e.message : String(e));
				parent.replaceChildren(status);
			}
		}
	}
	override focus(): void { super.focus(); this.frame?.focus(); }
	override layout(size: Dimension): void {
		if (this.element) { this.element.style.width = size.width + 'px'; this.element.style.height = size.height + 'px'; }
	}
	override clearInput(): void {
		++this.generation; this.mounted.clear(); this.frame = undefined; this.element?.replaceChildren();
		super.clearInput();
	}
	override dispose(): void { ++this.generation; super.dispose(); }
}
