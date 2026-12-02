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

  constructor(cfg: TelegramConfig = loadTelegramConfigFromEnv()) {
    this.botToken = cfg.botToken;
    this.demoChatId = cfg.demoChatId;
  }

  isConfigured(): boolean {
    return Boolean(this.botToken && this.demoChatId);
  }

  getDemoChatId(): string {
    return this.demoChatId;
  }

  async sendDemo(htmlMessage: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.isConfigured()) {
      return { ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID_TRADING_DEMO' };
    }
    const chunks = splitMessage(htmlMessage);
    for (const chunk of chunks) {
      const res = await this.postMessage(this.demoChatId, chunk, true);
      if (!res.ok) return res;
    }
    return { ok: true };
  }

  private async postMessage(
    chatId: string,
    text: string,
    useHtml: boolean,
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
        this.demoChatId = String(json.parameters.migrate_to_chat_id);
        return this.postMessage(this.demoChatId, text, useHtml);
      }

      if (useHtml && json.description?.toLowerCase().includes('parse')) {
        return this.postMessage(chatId, text, false);
      }

      return { ok: false, error: json.description ?? `HTTP ${res.status}` };
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
      return { ok: false, error: safeErr };
    }
  }
}
