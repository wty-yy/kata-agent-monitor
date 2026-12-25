import type {
  AntigravityAppTranscriptResponse,
  AppSettings,
  ArchiveStaleRequest,
  ArchiveStaleResponse,
  AuthStatusResponse,
  ConversationTranscriptResponse,
  CreateHostRequest,
  FeishuCardActionRequest,
  FeishuCardActionResponse,
  HostAgyVariantsResponse,
  HostInfo,
  HostPathsResponse,
  KillPaneRequest,
  LoginRequest,
  MarkAllReadRequest,
  MonitorSnapshot,
  MovePaneRequest,
  MovePaneResponse,
  NewWindowRequest,
  NewWindowResponse,
  OpenFeishuInTmuxRequest,
  OpenFeishuInTmuxResponse,
  PaneCaptureResponse,
  PaneInfo,
  PaneReplyResponse,
  RenameSessionRequest,
  SendFeishuMessageRequest,
  SendFeishuMessageResponse,
  SendKeyRequest,
  SendMessageRequest,
  SetArchiveRequest,
  SetPinRequest,
  SetReadRequest,
  SshConfigResponse,
  StandaloneTranscriptResponse,
  SwitchAgyErrorCode,
  SwitchAgyRequest,
  SwitchAgyResponse,
  TestWebhookResponse,
  UpdateFeishuSessionRequest,
  UpdateHostRequest,
  UpdatePaneMetaRequest,
  UpdateSettingsRequest,
} from '@agent-monitor/shared';
import { tGlobal } from '../i18n';

export class ApiError extends Error {
  status: number;
  body?: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

const KNOWN_SWITCH_AGY_ERROR_CODES: ReadonlySet<string> = new Set<SwitchAgyErrorCode>([
  'PANE_BUSY',
  'NO_CONVERSATION_ID',
  'SWITCH_IN_PROGRESS',
]);

export function parseSwitchAgyErrorCode(payload: unknown): SwitchAgyErrorCode | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const rawCode = (payload as { code?: unknown }).code;
  if (typeof rawCode === 'string' && KNOWN_SWITCH_AGY_ERROR_CODES.has(rawCode)) {
    return rawCode as SwitchAgyErrorCode;
  }
  return undefined;
}

export class SwitchAgyApiError extends ApiError {
  code?: SwitchAgyErrorCode;

  constructor(message: string, status: number, code?: SwitchAgyErrorCode, body?: unknown) {
    super(message, status, body);
    this.name = 'SwitchAgyApiError';
    this.code = code;
  }
}

export function createSwitchAgyApiError(
  status: number,
  payload: unknown,
  fallbackMessage?: string,
): SwitchAgyApiError {
  const code = parseSwitchAgyErrorCode(payload);
  const msg =
    (payload &&
    typeof payload === 'object' &&
    'error' in payload &&
    typeof (payload as { error?: unknown }).error === 'string'
      ? (payload as { error: string }).error
      : null) ||
    (payload &&
    typeof payload === 'object' &&
    'message' in payload &&
    typeof (payload as { message?: unknown }).message === 'string'
      ? (payload as { message: string }).message
      : null) ||
    (typeof payload === 'string' && payload.trim() ? payload.trim() : null) ||
    fallbackMessage ||
    tGlobal('common.requestFailed', { status });
  return new SwitchAgyApiError(msg, status, code, payload);
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers,
  });

  if (res.status === 401) {
    if (!path.startsWith('/api/auth/')) {
      unauthorizedHandler?.();
    }
  }

  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const payload = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');

  if (!res.ok) {
    const msg =
      (payload && typeof payload === 'object' && 'error' in payload && typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : null) ||
      (payload && typeof payload === 'object' && 'message' in payload && typeof (payload as { message?: unknown }).message === 'string'
        ? (payload as { message: string }).message
        : null) ||
      (typeof payload === 'string' && payload.trim() ? payload.trim() : null) ||
      tGlobal('common.requestFailed', { status: res.status });
    throw new ApiError(msg, res.status, payload);
  }

  return payload as T;
}

export const api = {
  // Auth
  getAuthStatus(): Promise<AuthStatusResponse> {
    return request<AuthStatusResponse>('/api/auth/status');
  },

  login(body: LoginRequest): Promise<{ ok?: boolean; authenticated?: boolean }> {
    return request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  logout(): Promise<{ ok?: boolean }> {
    return request('/api/auth/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  // Monitor snapshot
  getState(): Promise<MonitorSnapshot> {
    return request<MonitorSnapshot>('/api/state');
  },

  // Hosts
  getSshConfig(): Promise<SshConfigResponse> {
    return request<SshConfigResponse>('/api/hosts/ssh-config');
  },

  createHost(body: CreateHostRequest): Promise<HostInfo> {
    return request<HostInfo>('/api/hosts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updateHost(hostId: string, body: UpdateHostRequest): Promise<HostInfo> {
    return request<HostInfo>(`/api/hosts/${encodeURIComponent(hostId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  deleteHost(hostId: string): Promise<{ ok?: boolean }> {
    return request(`/api/hosts/${encodeURIComponent(hostId)}`, {
      method: 'DELETE',
    });
  },

  reconnectHost(hostId: string): Promise<{ ok?: boolean; host?: HostInfo }> {
    return request(`/api/hosts/${encodeURIComponent(hostId)}/reconnect`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  getHostPaths(
    hostId: string,
    query = '',
    options?: { limit?: number; signal?: AbortSignal },
  ): Promise<HostPathsResponse> {
    const q = new URLSearchParams();
    if (query) q.set('q', query);
    if (options?.limit !== undefined) q.set('limit', String(options.limit));
    const qs = q.toString();
    return request<HostPathsResponse>(
      `/api/hosts/${encodeURIComponent(hostId)}/paths${qs ? `?${qs}` : ''}`,
      { signal: options?.signal },
    );
  },

  fetchHostAgyVariants(
    hostId: string,
    refresh = false,
    options?: { signal?: AbortSignal },
  ): Promise<HostAgyVariantsResponse> {
    const qs = refresh ? '?refresh=1' : '';
    return request<HostAgyVariantsResponse>(
      `/api/hosts/${encodeURIComponent(hostId)}/agy-variants${qs}`,
      { signal: options?.signal },
    );
  },

  // Panes
  capturePane(paneKey: string, lines = 300): Promise<PaneCaptureResponse> {
    const q = new URLSearchParams({ lines: String(lines) });
    return request<PaneCaptureResponse>(
      `/api/panes/${encodeURIComponent(paneKey)}/capture?${q.toString()}`,
    );
  },

  getPaneReply(paneKey: string): Promise<PaneReplyResponse> {
    return request<PaneReplyResponse>(
      `/api/panes/${encodeURIComponent(paneKey)}/reply`,
    );
  },

  sendMessage(paneKey: string, body: SendMessageRequest): Promise<{ ok?: boolean }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/send`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  sendKey(paneKey: string, body: SendKeyRequest): Promise<{ ok?: boolean }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/key`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  pasteImage(
    paneKey: string,
    body: { mimeType: string; dataBase64: string },
  ): Promise<{ ok?: boolean; mode?: 'clipboard' | 'path'; path?: string }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/paste-image`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  setPaneRead(paneKey: string, body: SetReadRequest): Promise<{ ok?: boolean }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/read`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  setPanePin(paneKey: string, body: SetPinRequest): Promise<{ ok?: boolean }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/pin`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  setPaneArchived(
    paneKey: string,
    archived: boolean,
  ): Promise<PaneInfo | { ok?: boolean; paneKey?: string; archived?: boolean }> {
    const body: SetArchiveRequest = { archived };
    return request(`/api/panes/${encodeURIComponent(paneKey)}/archive`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  archiveStalePanes(req: ArchiveStaleRequest): Promise<ArchiveStaleResponse> {
    return request<ArchiveStaleResponse>('/api/panes/archive-stale', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },

  updatePaneMeta(paneKey: string, body: UpdatePaneMetaRequest): Promise<{ ok?: boolean }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/meta`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  toggleZoomPane(
    paneKey: string,
    zoomed?: boolean,
    opts?: { keepalive?: boolean }
  ): Promise<{ ok: boolean; changed?: boolean; zoomed?: boolean }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/zoom`, {
      method: 'POST',
      body: JSON.stringify(zoomed !== undefined ? { zoomed } : {}),
      ...(opts?.keepalive ? { keepalive: true } : {}),
    });
  },

  resizePaneWindow(
    paneKey: string,
    body: {
      cols: number;
      rows: number;
      restoreWindowSize?: 'latest' | 'largest' | 'smallest' | 'manual' | 'unset';
    },
    opts?: { keepalive?: boolean }
  ): Promise<{
    ok: boolean;
    width: number;
    height: number;
    prevWidth: number;
    prevHeight: number;
    prevWindowSize: string;
  }> {
    return request(`/api/panes/${encodeURIComponent(paneKey)}/resize`, {
      method: 'POST',
      body: JSON.stringify(body),
      ...(opts?.keepalive ? { keepalive: true } : {}),
    });
  },

  killPane(paneKey: string): Promise<{ ok?: boolean }> {
    const body: KillPaneRequest = { confirm: true };
    return request(`/api/panes/${encodeURIComponent(paneKey)}/kill`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async switchPaneAgyAccount(
    paneKey: string,
    payload: SwitchAgyRequest,
  ): Promise<SwitchAgyResponse> {
    try {
      return await request<SwitchAgyResponse>(
        `/api/panes/${encodeURIComponent(paneKey)}/switch-agy`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
    } catch (err) {
      if (err instanceof ApiError) {
        throw createSwitchAgyApiError(err.status, err.body, err.message);
      }
      throw err;
    }
  },

  markAllRead(body: MarkAllReadRequest = {}): Promise<{ ok?: boolean }> {
    return request('/api/panes/mark-all-read', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  // Tmux
  newWindow(body: NewWindowRequest): Promise<NewWindowResponse> {
    return request<NewWindowResponse>('/api/tmux/new-window', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  newPane(body: NewWindowRequest): Promise<NewWindowResponse> {
    return request<NewWindowResponse>('/api/tmux/new-pane', {
      method: 'POST',
      body: JSON.stringify({ ...body, mode: 'pane' }),
    });
  },

  renameSession(body: RenameSessionRequest): Promise<{ ok?: boolean }> {
    return request('/api/tmux/rename-session', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  movePane(body: MovePaneRequest): Promise<MovePaneResponse> {
    return request<MovePaneResponse>('/api/tmux/move-pane', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  // Feishu Agent Headless Conversations
  getFeishuTranscript(paneKey: string, maxTurns = 40): Promise<ConversationTranscriptResponse> {
    const q = new URLSearchParams({ maxTurns: String(maxTurns) });
    return request<ConversationTranscriptResponse>(
      `/api/feishu/sessions/${encodeURIComponent(paneKey)}/transcript?${q.toString()}`,
    );
  },

  updateFeishuSession(
    paneKey: string,
    body: UpdateFeishuSessionRequest,
  ): Promise<{ ok: boolean; pane?: PaneInfo | null }> {
    return request(`/api/feishu/sessions/${encodeURIComponent(paneKey)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  sendFeishuMessage(
    paneKey: string,
    text: string,
    mode?: SendFeishuMessageRequest['mode'],
  ): Promise<SendFeishuMessageResponse> {
    const body: SendFeishuMessageRequest = mode ? { text, mode } : { text };
    return request<SendFeishuMessageResponse>(
      `/api/feishu/sessions/${encodeURIComponent(paneKey)}/send`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  },

  triggerFeishuCardAction(
    paneKey: string,
    payload: FeishuCardActionRequest,
  ): Promise<FeishuCardActionResponse> {
    return request<FeishuCardActionResponse>(
      `/api/feishu/sessions/${encodeURIComponent(paneKey)}/card-action`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  uploadFeishuImage(
    paneKey: string,
    body: { mimeType: string; dataBase64: string },
  ): Promise<{ ok: boolean; path: string }> {
    return request<{ ok: boolean; path: string }>(
      `/api/feishu/sessions/${encodeURIComponent(paneKey)}/upload-image`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  },

  cancelFeishuTurn(paneKey: string): Promise<{ ok: boolean; cancelled: boolean }> {
    return request(`/api/feishu/sessions/${encodeURIComponent(paneKey)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  openFeishuInTmux(
    paneKey: string,
    body: OpenFeishuInTmuxRequest = {},
  ): Promise<OpenFeishuInTmuxResponse> {
    return request<OpenFeishuInTmuxResponse>(
      `/api/feishu/sessions/${encodeURIComponent(paneKey)}/open-tmux`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  },

  // Standalone non-tmux Agent Transcripts
  getStandaloneTranscript(paneKey: string, maxTurns = 40): Promise<StandaloneTranscriptResponse> {
    const q = new URLSearchParams({ maxTurns: String(maxTurns) });
    return request<StandaloneTranscriptResponse>(
      `/api/standalone/sessions/${encodeURIComponent(paneKey)}/transcript?${q.toString()}`,
    );
  },

  // Antigravity App Read-Only Transcripts (supports weak ETag / 304 Not Modified)
  async fetchAntigravityAppTranscript(
    paneKey: string,
    maxTurns = 40,
    etag?: string,
  ): Promise<
    | { notModified: true; etag: string | null }
    | { notModified: false; data: AntigravityAppTranscriptResponse; etag: string | null }
  > {
    const q = new URLSearchParams({ maxTurns: String(maxTurns) });
    const headers = new Headers();
    if (etag) {
      headers.set('If-None-Match', etag);
    }

    const path = `/api/antigravity-app/sessions/${encodeURIComponent(paneKey)}/transcript?${q.toString()}`;
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers,
    });

    if (res.status === 401) {
      unauthorizedHandler?.();
    }

    const nextEtag = res.headers.get('etag');
    if (res.status === 304) {
      return { notModified: true, etag: nextEtag ?? etag ?? null };
    }

    const contentType = res.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const payload = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');

    if (!res.ok) {
      const msg =
        (payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : null) ||
        (payload &&
        typeof payload === 'object' &&
        'message' in payload &&
        typeof (payload as { message?: unknown }).message === 'string'
          ? (payload as { message: string }).message
          : null) ||
        (typeof payload === 'string' && payload.trim() ? payload.trim() : null) ||
        tGlobal('common.requestFailed', { status: res.status });
      throw new ApiError(msg, res.status, payload);
    }

    return {
      notModified: false,
      data: payload as AntigravityAppTranscriptResponse,
      etag: nextEtag,
    };
  },

  // Settings
  getSettings(): Promise<AppSettings> {
    return request<AppSettings>('/api/settings');
  },

  updateSettings(body: UpdateSettingsRequest): Promise<AppSettings> {
    return request<AppSettings>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  testWebhook(): Promise<TestWebhookResponse> {
    return request<TestWebhookResponse>('/api/settings/test-webhook', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
};

export function setPaneArchived(paneKey: string, archived: boolean) {
  return api.setPaneArchived(paneKey, archived);
}

export function archiveStalePanes(req: ArchiveStaleRequest) {
  return api.archiveStalePanes(req);
}

export function fetchAntigravityAppTranscript(
  paneKey: string,
  maxTurns = 40,
  etag?: string,
) {
  return api.fetchAntigravityAppTranscript(paneKey, maxTurns, etag);
}

export function fetchHostAgyVariants(
  hostId: string,
  refresh = false,
  options?: { signal?: AbortSignal },
): Promise<HostAgyVariantsResponse> {
  return api.fetchHostAgyVariants(hostId, refresh, options);
}

export function switchPaneAgyAccount(
  paneKey: string,
  payload: SwitchAgyRequest,
): Promise<SwitchAgyResponse> {
  return api.switchPaneAgyAccount(paneKey, payload);
}

export function buildWsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}
