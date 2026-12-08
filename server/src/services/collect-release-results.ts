// Stop collecting after the first matching route has had time to compete.
// Late searches are read-only. Their results can never submit another transfer.
export function collectReleaseResults<T>(searches: Promise<T[]>[], windowMs = 2000) {
  return new Promise<{choices: T[]; failed: boolean}>(resolve => {
    let remaining = searches.length;
    let failed = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const choices: T[] = [];
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({choices, failed});
    }
    if (!remaining) finish();
    for (const search of searches) {
      search.then(rows => {
        if (finished) return;
        choices.push(...rows);
        if (rows.length && timer === undefined) timer = setTimeout(finish, windowMs);
      }, () => { failed = true; }).finally(() => { if (!--remaining) finish(); });
    }
  });
}
