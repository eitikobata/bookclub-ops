import { Injectable } from '@nestjs/common';

export class ReamazeApiError extends Error {}

/**
 * Writes to Re:amaze through its REST API (reamaze.com/api): HTTP Basic auth with a staff
 * member's login e-mail and API token, scoped to one brand's host. Configured with
 * REAMAZE_BRAND, REAMAZE_LOGIN_EMAIL and REAMAZE_API_TOKEN; REAMAZE_API_BASE overrides the host
 * (tests point it at a stand-in server).
 */
@Injectable()
export class ReamazeClient {
  configured() {
    return !!(this.base() && process.env.REAMAZE_LOGIN_EMAIL && process.env.REAMAZE_API_TOKEN);
  }

  /** A reply the customer sees (visibility 0) or an internal note (1). origin_id dedupes a retry. */
  async addMessage(slug: string, msg: { body: string; note: boolean; originId: string }) {
    await this.request('POST', `/conversations/${encodeURIComponent(slug)}/messages`, {
      message: { body: msg.body, visibility: msg.note ? 1 : 0, origin_id: msg.originId },
    });
  }

  /** Status 2 is "Done" in Re:amaze. */
  async markDone(slug: string) {
    await this.request('PUT', `/conversations/${encodeURIComponent(slug)}`, { conversation: { status: 2 } });
  }

  private base() {
    if (process.env.REAMAZE_API_BASE) return process.env.REAMAZE_API_BASE.replace(/\/$/, '');
    return process.env.REAMAZE_BRAND ? `https://${process.env.REAMAZE_BRAND}.reamaze.io/api/v1` : null;
  }

  private async request(method: string, path: string, body: unknown) {
    const auth = Buffer.from(`${process.env.REAMAZE_LOGIN_EMAIL}:${process.env.REAMAZE_API_TOKEN}`).toString('base64');
    let res: Response;
    try {
      res = await fetch(`${this.base()}${path}`, {
        method,
        headers: { authorization: `Basic ${auth}`, accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new ReamazeApiError(`Re:amaze unreachable: ${(e as Error).message}`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new ReamazeApiError(`Re:amaze answered ${res.status}${detail ? `: ${detail}` : ''}`);
    }
  }
}
