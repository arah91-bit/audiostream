export async function sendPushbulletAlert(
  apiKey: string,
  title: string,
  body: string
): Promise<void> {
  if (!apiKey) return;
  try {
    const res = await fetch('https://api.pushbullet.com/v2/pushes', {
      method: 'POST',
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
  } catch (err) {
    console.warn('Pushbullet alert error:', err);
  }
}
