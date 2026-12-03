import { redactSecrets } from '../domain/index.js';

export interface TelegramConfig {
  readonly botToken: string;
  readonly demoChatId: string;
  readonly psChatId?: string;
}

export function loadTelegramConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TelegramConfig {
  const clean = (v: string | undefined): string =>
    (v ?? '').toString().trim().replace(/^['"]|['"]$/g, '');
  return {
    botToken: clean(env.TELEGRAM_BOT_TOKEN),
    demoChatId: clean(env.TELEGRAM_CHAT_ID_TRADING_DEMO) || '-5509642518',
    psChatId: clean(env.TELEGRAM_CHAT_ID_PS) || undefined,
  };
}

function splitMessage(msg: string, maxLen: number = 3900): string[] {
  if (!msg || msg.length <= maxLen) return [msg || ''];
  const chunks: string[] = [];
  let remaining = msg;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let idx = remaining.lastIndexOf('\n\n', maxLen);
    if (idx === -1 || idx < maxLen * 0.3) idx = remaining.lastIndexOf('\n', maxLen);
    if (idx === -1 || idx < maxLen * 0.3) idx = maxLen;
    chunks.push(remaining.slice(0, idx));
    remaining = remaining.slice(idx).trimStart();
  }
  return chunks;
}

/**
 * Telegram notifier dedicated to Project 99 Trading Demo & Risk alerts.
 * Handles supergroup migration, HTML parse fallback, and never logs bot tokens.
 */
export class TelegramNotifier {
  private readonly botToken: string;
  private demoChatId: string;
  private psChatId: string;

  constructor(cfg: TelegramConfig = loadTelegramConfigFromEnv()) {
    this.botToken = cfg.botToken;
    this.demoChatId = cfg.demoChatId;
    this.psChatId = cfg.psChatId || '-1004377440384';
  }

  isConfigured(): boolean {
    return Boolean(this.botToken && this.demoChatId);
  }

  getDemoChatId(): string {
    return this.demoChatId;
  }

  getPsChatId(): string {
    return this.psChatId;
  }

  async sendDemo(htmlMessage: string): Promise<{ ok: boolean; error?: string }> {
    return this.sendToTarget(this.demoChatId, htmlMessage, 'DEMO');
  }

  async sendPs(htmlMessage: string): Promise<{ ok: boolean; error?: string }> {
    return this.sendToTarget(this.psChatId, htmlMessage, 'PS');
  }

  private async sendToTarget(
    chatId: string,
    htmlMessage: string,
    channel: 'DEMO' | 'PS',
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.botToken || !chatId) {
      return { ok: false, error: `Missing TELEGRAM_BOT_TOKEN or chatId for ${channel}` };
    }
    const chunks = splitMessage(htmlMessage);
    for (const chunk of chunks) {
      const res = await this.postMessage(chatId, chunk, true, channel);
      if (!res.ok) return res;
    }
    return { ok: true };
  }

  private async postMessage(
    chatId: string,
    text: string,
    useHtml: boolean,
    channel: 'DEMO' | 'PS',
  ): Promise<{ ok: boolean; error?: string }> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: useHtml ? text : text.replace(/<[^>]+>/g, ''),
      disable_web_page_preview: true,
    };
    if (useHtml) body.parse_mode = 'HTML';

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
        parameters?: { migrate_to_chat_id?: number };
      };

      if (res.ok && json.ok) {
        return { ok: true };
      }

      if (json.parameters?.migrate_to_chat_id) {
        const migrated = String(json.parameters.migrate_to_chat_id);
        if (channel === 'DEMO') this.demoChatId = migrated;
        else this.psChatId = migrated;
        return this.postMessage(migrated, text, useHtml, channel);
      }

      if (useHtml && json.description?.toLowerCase().includes('parse')) {
        return this.postMessage(chatId, text, false, channel);
      }

      return { ok: false, error: json.description ?? `HTTP ${res.status}` };
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
      return { ok: false, error: safeErr };
    }
  }
}
