/** Full-page navigation between independently routed apps. Dev ports have separate logins. */
export function appUrl(app: 'host' | 'player', path = '/'): string {
  if (!import.meta.env.DEV) return `/${app}${path}`;
  const url = new URL(path, window.location.origin);
  url.port = app === 'host' ? '5173' : '5174';
  return url.href;
}
