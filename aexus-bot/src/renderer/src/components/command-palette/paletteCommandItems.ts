import { isDarkThemeId, PRESENTATION_VIEWS, THEME_LABELS, type Preferences } from '../../../../shared/preferences';
import type { ViewState } from '../../../../shared/view';
import { emitAmbientFeedback } from '../../chat/ambientFeedback';
import { translate as uiText } from '../../i18n';
import type { HubContextAction } from '../../navigation/hubActivityStore';
import { openHubEntity } from '../../navigation/hubRouter';
import { indexCommandItem, QUICK_THEMES, type Action, type CommandItem } from './paletteScoring';

export function buildContextActionItems(
  hubContextActions: readonly HubContextAction[],
  onClose: () => void,
): CommandItem[] {
  return hubContextActions.map((action) =>
    indexCommandItem({
      id: `ctx:${action.id}`,
      section: 'context',
      title: action.title,
      subtitle: action.subtitle,
      keywords: `${action.title} ${action.subtitle ?? ''} ${action.keywords ?? ''} context action`,
      icon: action.icon ?? 'terminal',
      shortcut: action.shortcut,
      ephemeral: true,
      run: () => {
        onClose();
        void action.run();
      },
    }),
  );
}

export function buildCommandAndThemeItems(params: {
  view: ViewState;
  focusMode: boolean;
  canBack: boolean;
  canForward: boolean;
  onBack?: () => void;
  onForward?: () => void;
  currentTheme: Preferences['theme'];
  isHostManagedTheme?: boolean;
  modKey: string;
  act: Action;
  onClose: () => void;
  onToggleFocusMode: () => void;
  onOpenShortcuts: () => void;
  onRefreshHosts: () => void;
  isZh: boolean;
}): CommandItem[] {
  const {
    view,
    focusMode,
    canBack,
    canForward,
    onBack,
    onForward,
    currentTheme,
    isHostManagedTheme,
    modKey,
    act,
    onClose,
    onToggleFocusMode,
    onOpenShortcuts,
    onRefreshHosts,
    isZh,
  } = params;
  const list: CommandItem[] = [];
  if (canBack && onBack) {
    list.push({
      id: 'nav:back',
      section: 'navigation',
      title: uiText('Navigate back'),
      subtitle: uiText('Return to previous view'),
      keywords: 'back previous history navigation return',
      icon: 'arrow-left',
      shortcut: `${modKey}[`,
      run: () => {
        onClose();
        onBack();
      },
    });
  }
  if (canForward && onForward) {
    list.push({
      id: 'nav:forward',
      section: 'navigation',
      title: uiText('Navigate forward'),
      subtitle: uiText('Return to next view'),
      keywords: 'forward next history navigation',
      icon: 'arrow-right',
      shortcut: `${modKey}]`,
      run: () => {
        onClose();
        onForward();
      },
    });
  }
  list.push(
    {
      id: 'nav:library',
      section: 'navigation',
      title: uiText('Library'),
      subtitle: isZh ? '文件、工作空间与云主机' : 'Files, Workspaces & Cloud Hosts',
      keywords: 'library files hosts workspaces storage 资源库 文件 云主机',
      icon: 'library',
      shortcut: `${modKey}⇧L`,
      feedback: {
        icon: 'library',
        tone: 'info',
        label: uiText('Switched to {0}', [uiText('Library')]),
        durationMs: 1500,
      },
      run: () => {
        onClose();
        void act('view.open', { kind: 'settings', settings: 'library' });
      },
    },
    {
      id: 'nav:library-hosts',
      section: 'navigation',
      title: uiText('Cloud Hosts'),
      subtitle: uiText('Browse connected SSH servers & permissions'),
      keywords: 'cloud hosts ssh remote servers library',
      icon: 'server-environment',
      feedback: {
        icon: 'server-environment',
        tone: 'info',
        label: uiText('Opened {0}', [uiText('Cloud Hosts')]),
        durationMs: 1600,
      },
      run: () => {
        onClose();
        void openHubEntity({ kind: 'library', section: 'hosts', title: uiText('Cloud Hosts') }, { mode: 'jump' });
      },
    },
    {
      id: 'nav:messages',
      section: 'navigation',
      title: uiText('Bots'),
      subtitle: isZh ? 'AI 员工、群组与频道' : 'Employees, Groups & Channels',
      keywords: 'bots bot message chat inbox dm groups channels 频道 群组 机器人',
      icon: 'robot',
      feedback: {
        icon: 'robot',
        tone: 'info',
        label: uiText('Switched to {0}', [uiText('Bots')]),
        durationMs: 1500,
      },
      run: () => {
        onClose();
        void act('view.select', { id: 'messages' });
      },
    },
    {
      id: 'act:focus',
      section: 'actions',
      title: uiText(focusMode ? 'Exit focus mode' : 'Enter focus mode'),
      subtitle: uiText('Hide sidebars for distraction-free reading and writing'),
      keywords: 'focus zen mode distraction free sidebar collapse expand',
      icon: focusMode ? 'screen-normal' : 'screen-full',
      shortcut: `${modKey}⇧\\`,
      run: () => {
        onClose();
        onToggleFocusMode();
      },
    },
    {
      id: 'act:new-employee',
      section: 'actions',
      title: uiText('Create employee'),
      subtitle: uiText('Add a new AI teammate to your workspace'),
      keywords: 'new create employee agent teammate hire',
      icon: 'person-add',
      run: () => {
        onClose();
        void act('view.open', { kind: 'employee' });
      },
    },
    {
      id: 'act:settings-compute-hosts',
      section: 'actions',
      title: isZh ? '设置 · 算力与云主机' : 'Settings · Compute & Cloud Hosts',
      subtitle: isZh ? '管理 SSH 云主机、远程算力与连接权限' : 'Manage SSH cloud hosts, remote compute & access',
      keywords: 'settings compute cloud hosts ssh remote server gpu machine 算力 云主机 设置',
      icon: 'server-environment',
      badge: isZh ? '设置' : 'Settings',
      feedback: {
        icon: 'server-environment',
        tone: 'info',
        label: isZh ? '已打开算力与云主机设置' : 'Opened Compute & Cloud Hosts',
        durationMs: 1600,
      },
      run: () => {
        onClose();
        void act('view.open', { kind: 'settings', settings: 'hosts' });
      },
    },
    {
      id: 'act:settings',
      section: 'actions',
      title: uiText('Settings'),
      subtitle: uiText('Appearance, language, models & wallpapers'),
      keywords: 'settings preferences config theme language wallpaper 设置',
      icon: 'gear',
      shortcut: `${modKey},`,
      run: () => {
        onClose();
        void act('view.open', { kind: 'settings' });
      },
    },
    {
      id: 'act:shared-files',
      section: 'actions',
      title: uiText('Files and assets'),
      subtitle: uiText('Toggle the shared files drawer'),
      keywords: 'shared files assets drawer folder',
      icon: 'folder-opened',
      feedback: {
        icon: 'folder-opened',
        tone: 'info',
        label: uiText(view.shared ? 'Shared files closed' : 'Shared files opened'),
        durationMs: 1600,
      },
      run: () => {
        onClose();
        void act('view.shared', { enabled: !view.shared });
      },
    },
    {
      id: 'act:refresh-hosts',
      section: 'actions',
      title: uiText('Refresh host status'),
      subtitle: uiText('Check SSH connectivity for connected cloud hosts'),
      keywords: 'cloud hosts ssh refresh status check',
      icon: 'refresh',
      run: () => {
        onClose();
        onRefreshHosts();
        emitAmbientFeedback({ icon: 'refresh', tone: 'accent', label: uiText('Checking hosts…') });
      },
    },
    {
      id: 'act:shortcuts',
      section: 'actions',
      title: uiText('Keyboard shortcuts'),
      subtitle: uiText('View all navigation and messaging shortcuts'),
      keywords: 'keyboard shortcuts keys help cheatsheet hotkeys',
      icon: 'zap',
      shortcut: `${modKey}/`,
      run: () => {
        onClose();
        onOpenShortcuts();
      },
    },
  );

  for (const preset of QUICK_THEMES) {
    const label = uiText(THEME_LABELS[preset.id]);
    const isCurrent = currentTheme === preset.id;
    list.push({
      id: `theme:${preset.id}`,
      section: 'themes',
      title: uiText('Theme · {0}', [label]),
      subtitle: isCurrent ? uiText('Current theme') : uiText('Switch active view appearance'),
      keywords: `theme color appearance dark light ${preset.id} ${label}`,
      swatch: preset.swatch,
      badge: isCurrent ? '✓' : undefined,
      badgeTone: isCurrent ? 'accent' : undefined,
      run: () => {
        const nextShellTheme = isDarkThemeId(preset.id) ? 'dark' : 'light';
        if (isHostManagedTheme) {
          window.__aexusHostControl?.setTheme(nextShellTheme);
        }
        onClose();
        void act('settings.set', {
          theme: preset.id,
          shellTheme: nextShellTheme,
          viewAppearance: Object.fromEntries(PRESENTATION_VIEWS.map((v) => [v, { theme: preset.id }])),
        });
        emitAmbientFeedback({ icon: 'color-mode', tone: 'accent', label: uiText('Theme · {0}', [label]) });
      },
    });
  }

  return list.map(indexCommandItem);
}
