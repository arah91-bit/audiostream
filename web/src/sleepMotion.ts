type MotionWindow = Window & {
  DeviceMotionEvent?: typeof DeviceMotionEvent & {
    requestPermission?: () => Promise<'granted' | 'denied'>;
  };
};

function motionEvent() {
  return (window as MotionWindow).DeviceMotionEvent;
}

export function needsSleepMotionPermission() {
  return typeof motionEvent()?.requestPermission === 'function';
}

export async function requestSleepMotionPermission() {
  try {
    return (await motionEvent()?.requestPermission?.()) === 'granted';
  } catch {
    return false;
  }
}

const MIN_SHAKE_ACCELERATION = 15;
const SHAKE_COOLDOWN_MS = 1500;

export function listenForSleepShake(onShake: () => void) {
  if (!motionEvent()) return;
  let lastShakeAt = -Infinity;
  function onMotion(event: DeviceMotionEvent) {
    const measured = event.acceleration;
    const hasMeasuredAcceleration =
      measured && [measured.x, measured.y, measured.z].some((value) => value != null);
    const acceleration = hasMeasuredAcceleration ? measured : event.accelerationIncludingGravity;
    if (!acceleration) return;
    const magnitude = Math.hypot(acceleration.x ?? 0, acceleration.y ?? 0, acceleration.z ?? 0);
    const strength = hasMeasuredAcceleration ? magnitude : Math.abs(magnitude - 9.81);
    const now = Date.now();
    if (strength < MIN_SHAKE_ACCELERATION || now - lastShakeAt < SHAKE_COOLDOWN_MS) return;
    lastShakeAt = now;
    onShake();
  }
  window.addEventListener('devicemotion', onMotion);
  return () => window.removeEventListener('devicemotion', onMotion);
}
