import { Injectable, Logger } from '@nestjs/common';

export type SlackResult = { sent: true } | { sent: false; reason: string };

/**
 * Posts to a Slack incoming webhook (SLACK_WEBHOOK_URL). Never throws: a Slack outage must not
 * fail the work that triggered the message. SLACK_ALERTS=off keeps the weekly report but
 * silences the alerts (for an environment whose channel should stay quiet).
 */
@Injectable()
export class SlackService {
  private readonly logger = new Logger(SlackService.name);

  configured() {
    return !!process.env.SLACK_WEBHOOK_URL;
  }

  alertsOn() {
    return this.configured() && process.env.SLACK_ALERTS !== 'off';
  }

  /** A link into the console, when the public address is known (APP_URL). */
  link(path: string, label: string) {
    const base = process.env.APP_URL?.replace(/\/$/, '');
    return base ? `<${base}/app/#/${path}|${label}>` : label;
  }

  async post(text: string): Promise<SlackResult> {
    const url = process.env.SLACK_WEBHOOK_URL;
    if (!url) return { sent: false, reason: 'SLACK_WEBHOOK_URL is not set' };
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        this.logger.error(`Slack answered ${res.status}`);
        return { sent: false, reason: `Slack answered ${res.status}` };
      }
      return { sent: true };
    } catch (e) {
      this.logger.error(`Slack unreachable: ${(e as Error).message}`);
      return { sent: false, reason: 'Slack unreachable' };
    }
  }
}
