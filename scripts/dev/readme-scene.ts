type Account = { id: string; email: string; label: string; plan: string; use: string };
type Snapshot = { boot_id: string; providers: Record<string, { credentials: Account[] }> };

const accounts = ['ada', 'bo', 'cy', 'dee'];
const labels = accounts.map((name) => name[0] + '•••');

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
  const rows = providers.claude?.credentials;
  if (
    Object.keys(providers).length !== 1 ||
    !Array.isArray(rows) ||
    rows.length !== accounts.length ||
    !accounts.every((name, index) => {
      const email = name + '@example.com';
      return rows.some(
        (row) =>
          row.id === 'claude-' + email + '.json' &&
          row.email === email &&
          row.label === labels[index] &&
          row.plan === 'Max 20x' &&
          row.use === (name === 'cy' ? 'off' : 'on')
      );
    })
  ) throw new Error('Expected the README stand-in accounts');
  return boot;
}

/** Check the rendered page too. Usage and Forecast may show only some accounts. */
export function readmeLabels(words: string, requireAll: boolean) {
  const seen = words.match(/[\p{L}\p{M}\p{N}._+-]*•••\d*/gu) ?? [];
  if (
    seen.some((label) => !labels.includes(label)) ||
    (requireAll && labels.some((label) => !seen.includes(label)))
  ) throw new Error('Unexpected account labels on the stand-in page');
}
