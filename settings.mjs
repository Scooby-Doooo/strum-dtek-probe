// How often DTEK is asked and how long a region that refuses is left alone. Every value can be set from the environment.
const MINUTE = 60 * 1000;
// The page with the schedules is hundreds of kilobytes; the protection page is under one.
const SMALL_PAGE = 5000;

function minutes(env, name, fallback) {
  const text = (env[name] ?? '').trim();
  if (!text) return fallback * MINUTE;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number of minutes.`);
  return value * MINUTE;
}

export function readSettings(env) {
  const pauseMs = minutes(env, 'PAUSE_MINUTES', 60);
  return {
    intervalMs: minutes(env, 'MIN_INTERVAL_MINUTES', 20),
    pauseMs,
    pauseMaxMs: Math.max(pauseMs, minutes(env, 'PAUSE_MAX_MINUTES', 360)),
  };
}

// The first refusal costs one pause, and each one after it doubles the wait up to the limit.
export function refusalPause(settings, refusals) {
  return Math.min(settings.pauseMs * 2 ** Math.min(Math.max(refusals, 1) - 1, 20), settings.pauseMaxMs);
}

// Timed runs start up to two minutes apart from the timer, so a visit a little short of the interval still counts as due.
export function isDue(settings, visitedAt, now) {
  const last = Date.parse(visitedAt ?? '');
  return !(last > now - Math.max(0, settings.intervalMs - 3 * MINUTE));
}

// A page without a schedule: did the site refuse, or did it open and show something else?
export function isRefusal(code, html) {
  return code === 403 || code === 429 || /hcaptcha|Request unsuccessful/i.test(html)
    || (html.length < SMALL_PAGE && /_Incapsula_Resource/.test(html));
}
