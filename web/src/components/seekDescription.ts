// Position is measured on the recording, time left at the chosen listening speed.
export function seekDescription(elapsed: number, remaining: number) {
  const time = (seconds: number) => {
    const s = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(s / 3600);
    const minutes = Math.floor(s / 60) % 60;
    const unit = (n: number, label: string) => n + ' ' + label + (n === 1 ? '' : 's');
    return [hours && unit(hours, 'hour'), minutes && unit(minutes, 'minute'),
      (s % 60 || !s) && unit(s % 60, 'second')].filter(Boolean).join(' ');
  };
  return time(elapsed) + ' elapsed, ' + time(remaining) + ' remaining';
}
