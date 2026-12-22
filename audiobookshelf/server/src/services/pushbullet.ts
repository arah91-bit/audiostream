import type { DatabaseSync } from 'node:sqlite';

async function sendPushbulletAlert(
  apiKey: string,
  title: string,
  body: string
): Promise<boolean> {
  try {
    const res = await fetch('https://api.pushbullet.com/v2/pushes', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      headers: {
        'Access-Token': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'note',
        title,
        body,
      }),
    });
    if (!res.ok) {
      console.warn(`Pushbullet alert failed (${res.status})`);
    }
    return res.ok;
  } catch (err) {
    console.warn('Pushbullet alert error:', err);
    return false;
  }
}

export class PushbulletAlerts {
  private readonly inFlight = new Map<string | symbol, Promise<boolean>>();

  constructor(
    private readonly apiKey: () => string,
    private readonly db: DatabaseSync
  ) {}

  get enabled(): boolean {
    return Boolean(this.apiKey());
  }

  async drain(): Promise<void> {
    await Promise.all(this.inFlight.values());
  }

  async send(title: string, body: string, deliveryKey?: string): Promise<boolean> {
    const apiKey = this.apiKey();
    if (!apiKey) return false;

    const key = deliveryKey ?? Symbol();
    const inFlight = this.inFlight.get(key);
    if (inFlight) return inFlight;

    const delivery = this.deliver(apiKey, title, body, deliveryKey).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, delivery);
    return delivery;
  }

  private async deliver(
    apiKey: string,
    title: string,
    body: string,
    deliveryKey?: string
  ): Promise<boolean> {
    try {
      if (
        deliveryKey &&
        this.db.prepare(
          'SELECT 1 FROM delivered_grab_failure_alerts WHERE delivery_key = ?'
        ).get(deliveryKey)
      ) {
        return true;
      }

      const delivered = await sendPushbulletAlert(apiKey, title, body);
      if (delivered && deliveryKey) {
        this.db.prepare(
          'INSERT OR IGNORE INTO delivered_grab_failure_alerts (delivery_key) VALUES (?)'
        ).run(deliveryKey);
      }
      return delivered;
    } catch (err) {
      console.warn('Could not track Pushbullet alert delivery:', err);
      return false;
    }
  }
}
