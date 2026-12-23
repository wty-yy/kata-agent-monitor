import type { AppSettings, PaneInfo, TestWebhookResponse } from '@agent-monitor/shared';

export interface WebhookEventPayload {
  event: 'needs_attention' | 'completed' | 'test';
  host: string;
  target: string;
  title: string;
  status: string;
  preview: string;
  timestamp: number;
}

export function isFeishuWebhookUrl(url: string): boolean {
  return url.includes('open.feishu.cn/open-apis/bot/v2/hook/');
}

export function buildWebhookBody(url: string, payload: WebhookEventPayload): Record<string, unknown> {
  if (isFeishuWebhookUrl(url)) {
    const tag =
      payload.event === 'needs_attention'
        ? '⚠️ 需要确认'
        : payload.event === 'completed'
          ? '✅ 任务完成'
          : '🔔 测试通知';
    const titlePart = payload.title ? ` (${payload.title})` : '';
    const previewPart = payload.preview ? `\n${payload.preview}` : '';
    return {
      msg_type: 'text',
      content: {
        text: `[Agent Monitor] ${tag} ${payload.host} / ${payload.target}${titlePart}${previewPart}`,
      },
    };
  }

  return {
    event: payload.event,
    host: payload.host,
    target: payload.target,
    title: payload.title,
    status: payload.status,
    preview: payload.preview,
    timestamp: payload.timestamp,
  };
}

export async function sendWebhook(
  url: string,
  payload: WebhookEventPayload
): Promise<TestWebhookResponse> {
  const trimmed = url.trim();
  if (!trimmed) {
    return { ok: false, error: 'Webhook URL is empty' };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Webhook URL must use http or https' };
    }
  } catch {
    return { ok: false, error: 'Invalid webhook URL' };
  }

  try {
    const body = buildWebhookBody(trimmed, payload);
    const response = await fetch(trimmed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'agent-monitor/0.1',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return {
        ok: false,
        statusCode: response.status,
        error: text.slice(0, 200) || `HTTP ${response.status}`,
      };
    }

    return { ok: true, statusCode: response.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export class WebhookDispatcher {
  private readonly getSettings: () => AppSettings;
  private readonly onError?: (err: string) => void;

  constructor(getSettings: () => AppSettings, onError?: (err: string) => void) {
    this.getSettings = getSettings;
    this.onError = onError;
  }

  public dispatchPaneEvent(event: 'needs_attention' | 'completed', pane: PaneInfo): void {
    const settings = this.getSettings();
    if (!settings.webhookEnabled || !settings.webhookUrl.trim()) return;
    if (!settings.webhookEvents.includes(event)) return;

    const title = pane.customAlias || pane.conversationTitle || pane.windowName || pane.currentCommand;
    const preview =
      pane.statusReason ||
      pane.latestReply?.promptHint ||
      pane.latestReply?.preview ||
      `${pane.agentKind} (${pane.status})`;

    const payload: WebhookEventPayload = {
      event,
      host: pane.hostName,
      target: pane.target,
      title,
      status: pane.status,
      preview: preview.slice(0, 300),
      timestamp: Date.now(),
    };

    void sendWebhook(settings.webhookUrl, payload).then((res) => {
      if (!res.ok && this.onError) {
        this.onError(`Webhook dispatch failed (${event} ${pane.key}): ${res.error ?? res.statusCode}`);
      }
    });
  }

  public async sendTest(overrideUrl?: string): Promise<TestWebhookResponse> {
    const settings = this.getSettings();
    const url = (overrideUrl ?? settings.webhookUrl).trim();
    return sendWebhook(url, {
      event: 'test',
      host: '本机',
      target: 'demo:1.0',
      title: 'Agent Monitor Test',
      status: 'completed',
      preview: 'Webhook 连通性测试成功 — 来自 Agent Monitor',
      timestamp: Date.now(),
    });
  }
}
