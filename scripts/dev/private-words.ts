// What a public picture must not show: an e-mail or a credential file that is not made up, or a name
// that says whose machine drew it. It asks the system and Git for those names, never a proxy.
import { homedir, hostname, userInfo } from 'node:os';

const ask = (...cmd: string[]) => {
  if (!Bun.which(cmd[0])) return '';
  return Bun.spawnSync(cmd, { stderr: 'ignore' }).stdout.toString().trim();
};

/** The names this machine and its Git go by. One of three ASCII letters or less says too little. */
export function machineNames(): string[] {
  const email = ask('git', 'config', 'user.email');
  const names = [
    homedir(),
    userInfo().username,
    process.platform === 'darwin' ? ask('id', '-F') : '',
    hostname().split('.')[0],
    ask('git', 'config', 'user.name'),
    email.split('@')[0],
  ];
  return [...new Set(names.filter((name) => name.length > 3 || /\P{ASCII}/u.test(name)))];
}

/** Every private word in `text`. The stand-in's own accounts are all @example.com. */
export function privateWords(text: string, names: string[]): string[] {
  const emails = text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [];
  const files =
    text.match(
      /\b(claude|codex|gemini|antigravity|kimi|qwen|iflow|vertex)-[^\s"'\\/]*\.json\b/gi
    ) ?? [];
  const named = names.filter((name) => {
    const plain = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return new RegExp(`(?<![A-Za-z0-9])${plain}(?![A-Za-z0-9])`, 'i').test(text);
  });
  const real = [...emails, ...files].filter((word) => !/@example\.com(\.json)?$/i.test(word));
  return [...new Set([...real, ...named])];
}
