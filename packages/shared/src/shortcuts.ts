export interface QuickKeyDefinition {
  id: string;
  label: string;
  shortLabel?: string;
  tmuxKey: string;
  tone?: 'default' | 'danger' | 'confirm' | 'accent';
  description: string;
}

export const QUICK_KEYS: QuickKeyDefinition[] = [
  { id: 'enter', label: 'Enter', shortLabel: '↵', tmuxKey: 'Enter', tone: 'accent', description: '发送回车确认' },
  { id: 'y', label: 'y', tmuxKey: 'y', tone: 'confirm', description: '确认 (y)' },
  { id: 'n', label: 'n', tmuxKey: 'n', tone: 'default', description: '拒绝 (n)' },
  { id: 'esc', label: 'Esc', tmuxKey: 'Escape', tone: 'default', description: '取消 / 返回' },
  { id: 'ctrl-c', label: 'Ctrl+C', shortLabel: '^C', tmuxKey: 'C-c', tone: 'danger', description: '中断当前任务' },
  { id: 'up', label: '↑', tmuxKey: 'Up', tone: 'default', description: '向上选择 / 上一条历史' },
  { id: 'down', label: '↓', tmuxKey: 'Down', tone: 'default', description: '向下选择 / 下一条历史' },
  { id: 'tab', label: 'Tab', tmuxKey: 'Tab', tone: 'default', description: '补全 / 切换焦点' },
  { id: 'space', label: 'Space', shortLabel: '␣', tmuxKey: 'Space', tone: 'default', description: '空格 / 勾选' },
  { id: 'ctrl-d', label: 'Ctrl+D', shortLabel: '^D', tmuxKey: 'C-d', tone: 'danger', description: '发送 EOF' },
];

export const ALLOWED_TMUX_KEYS = new Set<string>([
  'Enter',
  'Escape',
  'Tab',
  'BTab',
  'Space',
  'BSpace',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'PPage',
  'NPage',
  'C-c',
  'C-d',
  'C-z',
  'C-l',
  'C-u',
  'C-a',
  'C-e',
  'y',
  'n',
  'Y',
  'N',
  '1',
  '2',
  '3',
  '4',
  '5',
]);
