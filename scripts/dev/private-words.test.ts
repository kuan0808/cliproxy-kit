import { expect, test } from 'bun:test';
import { machineNames, privateWords } from './private-words.ts';

const NAMES = ['/Users/robin', 'robin', 'Robin Example', '王小明'];

test('the made-up accounts and ordinary words pass', () => {
  const words =
    'ada@example.com claude-ada@example.com.json a••• trading-engine Robinson snapshot.json';
  expect(privateWords(words, NAMES)).toEqual([]);
});

test('a real e-mail, credential file or name is found, whatever stands beside it', () => {
  const found = (words: string) => privateWords(words, NAMES);
  expect(found('Max 20x robin@mail.test')).toEqual(['robin@mail.test', 'robin']);
  expect(found('someone@example.com.evil.test')).toEqual(['someone@example.com.evil.test']);
  expect(found('id: codex-3f2a91bc-team.json')).toEqual(['codex-3f2a91bc-team.json']);
  expect(found('cd /Users/robin/work')).toEqual(['/Users/robin', 'robin']);
  expect(found('ROBIN EXAMPLE')).toEqual(['robin', 'Robin Example']);
  expect(found('由王小明使用')).toEqual(['王小明']);
});

test('a name is found across any white space, as the terminal pictures draw it', () => {
  expect(privateWords('by Robin\u00a0Example', ['Robin Example'])).toEqual(['Robin Example']);
  expect(privateWords('by Robin\nExample', ['Robin\u00a0Example'])).toEqual(['Robin\u00a0Example']);
});

test('a Chinese name of three characters in Git is a name of this machine', () => {
  const code = `import { machineNames } from './private-words.ts'; console.log(JSON.stringify(machineNames()))`;
  const { stdout } = Bun.spawnSync([process.execPath, '-e', code], {
    cwd: import.meta.dir,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: '王小明',
    },
  });
  expect(JSON.parse(stdout.toString())).toContain('王小明');
});
