/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAccessibilityService } from '../../../../../platform/accessibility/common/accessibility.js';
import { AccessibilitySignal, AccessibilitySignalService, Sound } from '../../../../../platform/accessibilitySignal/browser/accessibilitySignalService.js';
import { ADE_DAILY_BILLING_STORAGE_KEY, ADE_SESSION_BILLING_STORAGE_KEY, getAdeDailyBilling, getAdeSessionBilling, resetAdeBillingStoreForTests } from '../../../../../platform/ade/common/adeBillingStore.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { estimateTokenCostUsd } from '../../../../../platform/ade/common/adeModelPricing.js';
import { IConfigurationChangeEvent } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { NullTelemetryService } from '../../../../../platform/telemetry/common/telemetryUtils.js';
import { showBrowserToast } from '../../../../services/host/browser/toasts.js';
import { IStatusbarEntry, IStatusbarService } from '../../../../services/statusbar/browser/statusbar.js';
import { IChatService, IChatUsage } from '../../../chat/common/chatService/chatService.js';
import { ChatSessionStatus, IChatSessionItemsDelta, IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { ChatResponseModelChangeReason, IChatModel, IChatRequestModel, IChatResponseModel } from '../../../chat/common/model/chatModel.js';
import { IChatAgentInvocationEvent, IChatAgentRequest, IChatAgentResult, IChatAgentService } from '../../../chat/common/participants/chatAgents.js';
import { AdeChatBillingContribution } from '../../browser/adeChatBilling.js';
import {
	AdeCompletionChimeContribution,
	AEXUS_COMPLETION_CHIME_CONFIG_KEY,
	AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY,
	pendingSessions,
} from '../../browser/adeOmniJump.js';
import {
	AdeTelemetryHudContribution,
	computeAgentFinOpsMetrics,
	formatPendingWorkPillText,
	formatTelemetryHudPillText,
	selectPrimaryHostTelemetry,
} from '../../browser/adeTelemetryHudContribution.js';

suite('Telemetry HUD', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('marks incomplete and estimated daily totals without calling unknown costs zero', () => {
		const base = { todaySpendUsd: 0, cacheSavedUsd: 0, pendingCount: 0, chimeMuted: true, unpricedTurns: 1 };
		assert.strictEqual(formatTelemetryHudPillText(base), '$(mute) Today Rate unavailable');
		assert.strictEqual(formatTelemetryHudPillText({ ...base, todaySpendUsd: 1, estimatedTurns: 1 }), '$(mute) Today ~$1.00 (partial)');
	});

	test('settles only dispatched Aexus turns, including hidden and cancelled requests, across windows and reload', () => {
		resetAdeBillingStoreForTests();
		store.add({ dispose: resetAdeBillingStoreForTests });
		const storage = store.add(new InMemoryStorageService());
		const dispatch = store.add(new Emitter<IChatAgentInvocationEvent>());
		const models = new Map<string, IChatModel>();
		const mount = () => store.add(new AdeChatBillingContribution(
			upcastPartial<IChatAgentService>({ onWillInvokeAgent: dispatch.event }),
			upcastPartial<IChatService>({ getSession: uri => models.get(uri.toString()) }),
			upcastPartial<IChatSessionsService>({ getSessionOption: (_, id) => id === 'model' ? 'claude-sonnet-4-5' : undefined }),
			new TestConfigurationService(), storage,
		));
		const run = (uri: string, id: string, costUsd?: number, cancel = false, model = 'gpt-5.2') => {
			const sessionResource = URI.parse(uri);
			const change = store.add(new Emitter<ChatResponseModelChangeReason>());
			let usage: IChatUsage | undefined;
			let result: IChatAgentResult | undefined;
			const response = upcastPartial<IChatResponseModel>({
				onDidChange: change.event, get usage() { return usage; }, get result() { return result; },
				get isCanceled() { return cancel; }, completedAt: Date.now(),
			});
			const session: IChatModel = upcastPartial<IChatModel>({
				sessionResource, getRequests: () => [turn], onDidDispose: Event.None,
			});
			const turn = upcastPartial<IChatRequestModel>({ id, session, response, requestTimestamp: Date.now(), isHiddenFromTranscript: true });
			models.set(uri, session);
			dispatch.fire({ agentId: sessionResource.scheme, request: upcastPartial<IChatAgentRequest>({ sessionResource, requestId: id }) });
			if (costUsd !== undefined || cancel) {
				usage = { kind: 'usage', promptTokens: 1000, completionTokens: 100 };
				change.fire({ reason: 'other' });
			}
			if (costUsd !== undefined) {
				result = { metadata: { aexusUsage: { model, inputTokens: 900, cacheReadTokens: 100, outputTokens: 100, totalTokens: 1100, costUsd } } };
			}
			change.fire({ reason: 'completedRequest' });
			change.fire({ reason: 'completedRequest' });
		};
		const one = 'aexus-codex:/project-a';
		const two = 'aexus-claude:/secretary-b';
		const first = mount();
		run(one, 'first', 0.25);
		run(one, 'queued', 0.5);
		run(one, 'no-usage');
		run('other:/unrelated', 'other', 9);
		const price = estimateTokenCostUsd({ model: 'gpt-5.2', engineId: 'aexus-codex', inputTokens: 900, cacheReadTokens: 100, outputTokens: 100, totalTokens: 1100 }).costUsd;
		assert.ok(price > 0);
		assert.strictEqual(getAdeDailyBilling().totalCostUsd, 2 * price, 'catalog rate replaces reported engine amounts');
		assert.strictEqual(getAdeSessionBilling(one)?.totalCacheReadTokens, 200);
		assert.strictEqual(getAdeSessionBilling(one)?.model, 'gpt-5.2');
		const scope = StorageScope.APPLICATION;
		const target = StorageTarget.MACHINE;
		const fromFirst = [ADE_SESSION_BILLING_STORAGE_KEY, ADE_DAILY_BILLING_STORAGE_KEY].map(key => ({ key, value: storage.get(key, scope), scope, target }));
		first.dispose();
		resetAdeBillingStoreForTests();
		const second = mount();
		assert.strictEqual(getAdeDailyBilling().turnCount, 2);
		run(one, 'queued', 0.5);
		assert.strictEqual(getAdeDailyBilling().turnCount, 2);
		run('aexus-codex:/unpriced', 'unknown', 15, false, 'unpublished-architecture');
		assert.strictEqual(getAdeDailyBilling().totalCostUsd, 2 * price);
		assert.strictEqual(getAdeDailyBilling().unpricedTurns, 1);
		const beforeCancel = getAdeDailyBilling().estimatedTurns;
		run(two, 'cancelled', undefined, true);
		const today = getAdeDailyBilling();
		assert.strictEqual(today.turnCount, 4);
		assert.ok(today.totalCostUsd > 2 * price);
		assert.strictEqual(today.estimatedTurns, beforeCancel + 1);
		assert.strictEqual(getAdeSessionBilling(two)?.model, 'claude-sonnet-4-5');
		storage.storeAll(fromFirst, true);
		second.dispose();
		resetAdeBillingStoreForTests();
		mount();
		assert.strictEqual(getAdeDailyBilling().totalCostUsd, today.totalCostUsd);
		assert.strictEqual(getAdeDailyBilling().turnCount, 4);
	});

	test('Telemetry HUD computes FinOps cache savings and formats status bar & pending pills', () => {
		const metrics = computeAgentFinOpsMetrics({
			model: 'claude-sonnet-4-5',
			engineId: 'claude',
			inputTokens: 100_000,
			outputTokens: 10_000,
			cacheReadTokens: 400_000,
		});
		assert.ok(metrics.costUsd > 0);
		assert.ok(metrics.cacheSavedUsd > 0);
		assert.strictEqual(metrics.cacheHitPct, 80);

		const pill = formatTelemetryHudPillText({
			todaySpendUsd: 1.26,
			cacheSavedUsd: 4.10,
			hostLabel: 'bupt208',
			gpuUtilPct: 94.4,
			rttMs: 16.2,
			pendingCount: 2,
			chimeMuted: false,
		});
		assert.strictEqual(pill, '$(unmute) Today $1.26 (Cache saved $4.10) · bupt208 GPU 94% · 16ms');

		const mutedPill = formatTelemetryHudPillText({
			todaySpendUsd: 0.5,
			cacheSavedUsd: 0,
			pendingCount: 0,
			chimeMuted: true,
		});
		assert.strictEqual(mutedPill, '$(mute) Today $0.50');

		assert.strictEqual(formatPendingWorkPillText(0), '');
		assert.strictEqual(formatPendingWorkPillText(3), '● 3 pending');

		const hosts: IAdeCloudHost[] = [
			{
				id: 'h1',
				name: 'cpu-box',
				alias: 'cpu-box',
				hostName: '10.0.0.1',
				port: 22,
				os: 'linux',
				recentDirectories: [],
				source: 'user',
				createdAt: 1,
				updatedAt: 1,
				lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 25 },
			},
			{
				id: 'h2',
				name: 'gpu-node',
				alias: 'gpu-node',
				hostName: '10.0.0.2',
				port: 22,
				os: 'linux',
				recentDirectories: [],
				source: 'user',
				createdAt: 1,
				updatedAt: 1,
				lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 14, gpuUtilPct: 88 },
			},
		];
		assert.deepStrictEqual(selectPrimaryHostTelemetry(hosts), {
			hostLabel: 'gpu-node',
			gpuUtilPct: 88,
			rttMs: 14,
		});
	});

	test('global audio mute silences completion chime, Telemetry HUD icon, AccessibilitySignalService, and browser toasts by default', async () => {
		const config = new TestConfigurationService();
		const sessionDelta = store.add(new Emitter<IChatSessionItemsDelta>());
		const sessionsStub = upcastPartial<IChatSessionsService>({ onDidChangeSessionItems: sessionDelta.event });

		// 1. AdeCompletionChimeContribution: muted by default even if completionChime is enabled; plays only when muteAllAudio=false AND completionChime=true.
		let audioContextConstructed = 0;
		const g = globalThis as unknown as { AudioContext?: unknown; webkitAudioContext?: unknown };
		const origAudioContext = g.AudioContext;
		const origWebkitAudioContext = g.webkitAudioContext;
		class FakeAudioContext {
			currentTime = 0;
			destination = {};
			constructor() { audioContextConstructed++; }
			createOscillator() {
				return {
					type: 'sine',
					frequency: { setValueAtTime: () => { } },
					connect: () => { },
					start: () => { },
					stop: () => { },
				};
			}
			createGain() {
				return {
					gain: { setValueAtTime: () => { }, exponentialRampToValueAtTime: () => { } },
					connect: () => { },
				};
			}
			async close() { }
		}
		g.AudioContext = FakeAudioContext;
		g.webkitAudioContext = undefined;
		store.add({
			dispose: () => {
				g.AudioContext = origAudioContext;
				g.webkitAudioContext = origWebkitAudioContext;
				pendingSessions.clear();
			},
		});

		store.add(new AdeCompletionChimeContribution(sessionsStub, config));
		const fireComplete = (id: string) => {
			const resource = URI.parse(`aexus-codex:/${id}`);
			const timing = { created: 0, lastRequestStarted: undefined, lastRequestEnded: undefined };
			sessionDelta.fire({ addedOrUpdated: [{ resource, label: id, status: ChatSessionStatus.InProgress, timing }] });
			sessionDelta.fire({ addedOrUpdated: [{ resource, label: id, status: ChatSessionStatus.Completed, timing }] });
		};

		// Default: muted
		fireComplete('mute-1');
		assert.strictEqual(audioContextConstructed, 0, 'completion chime must be muted by default');

		// completionChime=true alone still muted because muteAllAudio defaults to true
		await config.setUserConfiguration(AEXUS_COMPLETION_CHIME_CONFIG_KEY, true);
		fireComplete('mute-2');
		assert.strictEqual(audioContextConstructed, 0, 'muteAllAudio must override completionChime');

		// muteAllAudio=false with completionChime=false stays muted
		await config.setUserConfiguration(AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY, false);
		await config.setUserConfiguration(AEXUS_COMPLETION_CHIME_CONFIG_KEY, false);
		fireComplete('mute-3');
		assert.strictEqual(audioContextConstructed, 0, 'completionChime defaults to off even when muteAllAudio=false');

		// Only when BOTH muteAllAudio=false AND completionChime=true does chime play
		await config.setUserConfiguration(AEXUS_COMPLETION_CHIME_CONFIG_KEY, true);
		fireComplete('mute-4');
		assert.strictEqual(audioContextConstructed, 1, 'chime plays only when muteAllAudio=false and completionChime=true');

		const setConfig = async (cfg: TestConfigurationService, key: string, value: unknown) => {
			await cfg.setUserConfiguration(key, value);
			cfg.onDidChangeConfigurationEmitter.fire({
				affectsConfiguration: (section: string) => section === key || key.startsWith(`${section}.`) || section.startsWith(`${key}.`),
				affectedKeys: new Set([key]),
				change: { keys: [key], overrides: [] },
			} as unknown as IConfigurationChangeEvent);
		};

		// 2. AdeTelemetryHudContribution reflects muteAllAudio reactively.
		const hudConfig = new TestConfigurationService();
		const hudEntries: IStatusbarEntry[] = [];
		const statusbarStub = upcastPartial<IStatusbarService>({
			addEntry: (entry: IStatusbarEntry) => {
				hudEntries.push(entry);
				return {
					update: (next: IStatusbarEntry) => hudEntries.push(next),
					dispose: () => { },
				};
			},
		});
		store.add(new AdeTelemetryHudContribution(statusbarStub, sessionsStub, hudConfig, upcastPartial<IAdeCloudHostBackendService>({})));
		assert.ok(hudEntries.at(-1)?.text.startsWith('$(mute) '), 'HUD must start muted by default');
		assert.ok(String(hudEntries.at(-1)?.tooltip ?? '').includes('aexus.ade.muteAllAudio'), 'HUD tooltip must indicate global mute');

		await setConfig(hudConfig, AEXUS_COMPLETION_CHIME_CONFIG_KEY, true);
		assert.ok(hudEntries.at(-1)?.text.startsWith('$(mute) '), 'HUD stays muted while muteAllAudio is unset/true');

		await setConfig(hudConfig, AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY, false);
		assert.ok(hudEntries.at(-1)?.text.startsWith('$(unmute) '), 'HUD unmutes once muteAllAudio=false and completionChime=true');
		assert.ok(String(hudEntries.at(-1)?.tooltip ?? '').includes('Click to mute'), 'HUD tooltip reflects toggleable chime when global mute is off');

		await setConfig(hudConfig, AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY, true);
		assert.ok(hudEntries.at(-1)?.text.startsWith('$(mute) '), 'HUD re-mutes reactively on muteAllAudio=true');

		// 3. AccessibilitySignalService blocks isSoundEnabled, getEnabledState(sound), and playSound when muted or volume=0.
		const signalConfig = new TestConfigurationService({
			[AccessibilitySignal.taskCompleted.settingsKey]: { sound: 'on', announcement: 'off' },
			'accessibility.signalOptions.volume': 50,
		});
		const accessibilityStub = upcastPartial<IAccessibilityService>({
			onDidChangeScreenReaderOptimized: Event.None,
			isScreenReaderOptimized: () => false,
			status: () => { },
		});
		const signalService = store.add(new AccessibilitySignalService(signalConfig, accessibilityStub, NullTelemetryService));
		assert.strictEqual(signalService.isSoundEnabled(AccessibilitySignal.taskCompleted), false, 'sound disabled when muteAllAudio is default (true)');
		assert.strictEqual(signalService.getEnabledState(AccessibilitySignal.taskCompleted, false, 'sound').value, false);
		// playSound returns immediately without throwing/playing when muted
		await signalService.playSound(Sound.taskCompleted);

		// Unmute with volume=0 stays silent
		await setConfig(signalConfig, AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY, false);
		await setConfig(signalConfig, 'accessibility.signalOptions.volume', 0);
		assert.strictEqual(signalService.isSoundEnabled(AccessibilitySignal.taskCompleted), false, 'volume=0 keeps sound disabled');
		assert.strictEqual(signalService.getEnabledState(AccessibilitySignal.taskCompleted, false, 'sound').value, false);
		await signalService.playSound(Sound.taskCompleted);

		// Unmute with volume=50 enables sound
		await setConfig(signalConfig, 'accessibility.signalOptions.volume', 50);
		assert.strictEqual(signalService.isSoundEnabled(AccessibilitySignal.taskCompleted), true);
		assert.strictEqual(signalService.getEnabledState(AccessibilitySignal.taskCompleted, false, 'sound').value, true);

		// 4. showBrowserToast defaults Notification({ silent: true }) and re-checks mute getter after requestPermission().
		const notifCalls: Array<{ title: string; options?: NotificationOptions }> = [];
		const gNotif = globalThis as unknown as { Notification?: unknown };
		const origNotification = gNotif.Notification;
		class FakeNotification extends EventTarget {
			static requestPermission(): Promise<NotificationPermission> {
				return Promise.resolve('granted');
			}
			constructor(title: string, options?: NotificationOptions) {
				super();
				notifCalls.push({ title, options });
				setTimeout(() => this.dispatchEvent(new globalThis.Event('close')), 0);
			}
			close() { }
		}
		gNotif.Notification = FakeNotification;
		store.add({ dispose: () => { gNotif.Notification = origNotification; } });

		const toastController = { onDidCreateToast: () => { }, onDidDisposeToast: () => { } };
		await showBrowserToast(toastController, { title: 'Done', body: 'Finished' }, CancellationToken.None);
		assert.strictEqual(notifCalls[0]?.options?.silent, true, 'browser toast must default silent: true');
		await showBrowserToast(toastController, { title: 'ForcedMuted', body: 'StillSilent', silent: false }, CancellationToken.None, true);
		assert.strictEqual(notifCalls[1]?.options?.silent, true, 'muteAllAudio=true must force silent: true even when caller passes silent: false');
		await showBrowserToast(toastController, { title: 'Loud', body: 'Explicit', silent: false }, CancellationToken.None, false);
		assert.strictEqual(notifCalls[2]?.options?.silent, false, 'muteAllAudio=false honors explicit silent: false');

		// Toggling mute to true while Notification.requestPermission() is pending still produces silent: true.
		let dynamicMuted = false;
		let resolvePerm: ((perm: NotificationPermission) => void) | undefined;
		FakeNotification.requestPermission = () => new Promise<NotificationPermission>(resolve => { resolvePerm = resolve; });
		const pendingToast = showBrowserToast(toastController, { title: 'ToggledMidPrompt', body: 'MutedLater', silent: false }, CancellationToken.None, () => dynamicMuted);
		dynamicMuted = true;
		resolvePerm?.('granted');
		await pendingToast;
		assert.strictEqual(notifCalls[3]?.options?.silent, true, 'muteAllAudio getter re-checked after requestPermission() must enforce silent: true');
	});
});
