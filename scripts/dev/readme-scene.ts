type Account = { id: string; email: string; label: string; plan: string; use: string };
type Snapshot = { boot_id: string; providers: Record<string, { credentials: Account[] }> };

export function readmePage(url: string) {
  const page = new URL(url);
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*\/$/.test(url) || page.href !== url)
    throw new Error('Expected the stand-in page on loopback');
  return url;
}

export function readmeScene(snapshot: Snapshot, expectedBoot?: string) {
  const { boot_id: boot, providers } = snapshot;
  if (typeof boot !== 'string' || !boot || (expectedBoot !== undefined && boot !== expectedBoot))
    throw new Error('Unexpected stand-in instance');
  const matches = (provider: string, names: string[], plan: string) => {
    const rows = providers[provider]?.credentials;
    return Array.isArray(rows) && rows.length === names.length && names.every((name) => {
      const email = name + '@example.com';
      return rows.some(
        (row) =>
          row.id === provider + '-' + email + '.json' &&
          row.email === email &&
          row.label === name[0] + '•••' &&
          row.plan === plan &&
          row.use === (name === 'cy' ? 'off' : 'on')
      );
    });
  };
  if (
    Object.keys(providers).length !== 2 ||
    !matches('claude', ['ada', 'bo', 'cy'], 'Max 20x') ||
    !matches('codex', ['eve', 'fay'], 'Pro 200')
  ) throw new Error('Expected the README stand-in accounts');
  return boot;
}
