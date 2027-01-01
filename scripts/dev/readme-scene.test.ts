import { expect, test } from 'bun:test';
import { readmePage, readmeScene } from './readme-scene.ts';

const page = 'http://127.0.0.1:18441/';

test('only the stand-in root is a capture target', () => {
  expect(readmePage(page)).toBe(page);
  for (const other of [
    'https://example.com/',
    'http://127.0.0.1:18441@example.com/',
    'http://127.0.0.1:18441.evil.test/',
    page + 'management.html',
    page + '?source=other',
    page + '#/quota',
  ]) expect(() => readmePage(other)).toThrow();
});

const scene = () => ({
  boot_id: 'lab-run',
  providers: {
    claude: {
      credentials: [
        { id: 'claude-cy@example.com.json', email: 'cy@example.com', label: 'c•••', plan: 'Max 20x', use: 'off' },
        { id: 'claude-bo@example.com.json', email: 'bo@example.com', label: 'b•••', plan: 'Max 20x', use: 'on' },
        { id: 'claude-ada@example.com.json', email: 'ada@example.com', label: 'a•••', plan: 'Max 20x', use: 'on' },
      ],
    },
    codex: {
      credentials: [
        { id: 'codex-eve@example.com.json', email: 'eve@example.com', label: 'e•••', plan: 'Pro 200', use: 'on' },
        { id: 'codex-fay@example.com.json', email: 'fay@example.com', label: 'f•••', plan: 'Pro 200', use: 'on' },
      ],
    },
  },
});

test('the readme scene holds five sign-ins with cy off, in any routing order', () => {
  expect(readmeScene(scene(), 'lab-run')).toBe('lab-run');
  expect(() => readmeScene(scene(), 'another-run')).toThrow();
  expect(() => readmeScene({ ...scene(), boot_id: '' })).toThrow();
});

test('a substituted account, different policy or extra sign-in blocks capture', () => {
  for (const change of [
    { use: 'on' },
    { plan: 'Pro' },
    { label: 'z•••' },
    { email: 'other@example.com' },
    { id: 'other.json' },
  ]) {
    const snapshot = scene();
    Object.assign(snapshot.providers.claude.credentials[0], change);
    expect(() => readmeScene(snapshot)).toThrow();
  }
  const snapshot = scene();
  const rows = snapshot.providers.codex.credentials;
  rows.push(rows[0]);
  expect(() => readmeScene(snapshot)).toThrow();
  rows.splice(1, 1);
  expect(() => readmeScene(snapshot)).toThrow();
});
