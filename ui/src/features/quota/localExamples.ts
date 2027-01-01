/**
 * What Help gives a reader to copy into a client on their own machine: fixed commands and lines.
 * Nothing is read from or sent to the proxy, and no key, address or file of the reader's goes into
 * them (docs/architecture.md, "Local examples").
 */

/**
 * The band's two settings as Claude Code's `/config` lists them: the manifest's titles and
 * defaults (mod/.claude-plugin/plugin.json), which Help names in every language.
 */
export const BAND_SETTINGS = {
  handoffAt: { title: 'Suggest a handoff at (% of context)', defaultValue: 60 },
  confirmColdAbove: { title: 'Ask before a switch above (tokens)', defaultValue: 100_000 },
} as const;

/**
 * The `env` fragment to merge into Claude Code's settings.json: how long its prompt cache lasts in
 * the main conversation.
 */
export const cacheTtlFragment = (ttl: '5m' | '1h') =>
  JSON.stringify({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: ttl } }, null, 2);

const POOL_INSTALL = [
  'mkdir -p "$HOME/.local/bin"',
  'curl -fsSL https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool -o "$HOME/.local/bin/quota-pool"',
  'chmod +x "$HOME/.local/bin/quota-pool"',
  'export PATH="$HOME/.local/bin:$PATH"',
].join(' &&\n');

/**
 * Gemini CLI through the proxy with an API key: the two variables it reads for the Gemini API's
 * address and key (Gemini CLI docs/reference/configuration.md, GOOGLE_GEMINI_BASE_URL and
 * GEMINI_API_KEY), as placeholders the reader fills in. Plain lines, never a command: no key and
 * no shell expansion is ever in it.
 */
const GEMINI_ENV = [
  'GOOGLE_GEMINI_BASE_URL="<proxy address>"',
  'GEMINI_API_KEY="<client key>"',
].join('\n');

/** What a command takes as the reader's own address and key: never filled in by the page. */
const poolKeys = (address: string, key: string) =>
  `export QUOTA_POOL_URL='${address}'\nexport QUOTA_POOL_KEY='${key}'`;
export const geminiEnv = (address: string, key: string) =>
  GEMINI_ENV.replace('<proxy address>', address).replace('<client key>', key);

export const POOL_ASK = 'quota-pool --model claude-fable-5-2 --floor 25';

/** As docs/clients.md has them. Each file is checked before it is unpacked. */
const SESSION_INSTALL = [
  'p=darwin_arm64',
  'release=https://github.com/kuan0808/cliproxy-kit/releases/latest',
  'file=quota-session_$p.tar.gz',
  'curl -fsSLo "$file" "$release/download/$file" &&',
  '  curl -fsSLo checksums.txt "$release/download/checksums.txt" &&',
  `  awk -v file="$file" '$2 == file { print }' checksums.txt > archive.sha256 &&`,
  '  shasum -a 256 -c archive.sha256 &&',
  '  tar -xzf "$file" && quota-session/setup install --link',
].join('\n');
const SESSION_SETUP =
  '"${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup"';

/** The commands that differ by the shell of the reader's computer. */
export const SHELL = {
  poolInstall: POOL_INSTALL,
  poolKeys,
  sessionInstall: SESSION_INSTALL,
  sessionCodex: `${SESSION_SETUP} install --codex`,
  sessionRemove: `${SESSION_SETUP} remove --codex`,
};

const POWERSHELL_SETUP = '& "$HOME\\.local\\share\\cliproxy-kit\\quota-session\\setup.cmd"';
/**
 * The same on Windows, for PowerShell, 5.1 of Windows itself included. That one goes on after a
 * program that failed, so each exit code is checked, and a block pasted line by line goes on after
 * an error, so the steps stand in one `& { }`.
 */
export const POWERSHELL: typeof SHELL = {
  poolInstall: [
    '& {',
    "  $ErrorActionPreference = 'Stop'",
    "  $release = 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download'",
    '  $bin = "$HOME\\.local\\bin"',
    "  $files = 'quota-pool', 'quota-pool.cmd'",
    '  New-Item -ItemType Directory -Force $bin | Out-Null',
    '  foreach ($file in $files) {',
    '    curl.exe -fsSL "$release/$file" -o "$bin\\$file.new"',
    '    if ($LASTEXITCODE) { throw "$file was not downloaded" }',
    '  }',
    '  foreach ($file in $files) { Move-Item -Force "$bin\\$file.new" "$bin\\$file" }',
    '  $env:Path = "$bin;$env:Path"',
    '}',
  ].join('\n'),
  poolKeys: (address, key) => `$env:QUOTA_POOL_URL = '${address}'\n$env:QUOTA_POOL_KEY = '${key}'`,
  sessionInstall: [
    "$p = 'windows_amd64'",
    '& {',
    "  $ErrorActionPreference = 'Stop'",
    "  $release = 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download'",
    '  $file = "quota-session_$p.tar.gz"',
    '  $dir = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())',
    '  New-Item -ItemType Directory -Path $dir | Out-Null',
    '  Push-Location -LiteralPath $dir',
    '  try {',
    "    foreach ($name in $file, 'checksums.txt') {",
    '      curl.exe -fsSLO "$release/$name"',
    '      if ($LASTEXITCODE) { throw "$name was not downloaded" }',
    '    }',
    '    $sum = (Get-FileHash $file).Hash',
    '    if (!$sum -or (Get-Content checksums.txt) -notcontains "$sum  $file") {',
    '      throw "$file does not match its checksum"',
    '    }',
    '    tar.exe -xzf $file',
    '    if ($LASTEXITCODE) { throw "$file was not unpacked" }',
    '    .\\quota-session\\setup.cmd install --link',
    '  } finally {',
    '    Pop-Location',
    '    Remove-Item -LiteralPath $dir -Recurse -Force',
    '  }',
    '}',
  ].join('\n'),
  sessionCodex: `${POWERSHELL_SETUP} install --codex`,
  sessionRemove: `${POWERSHELL_SETUP} remove --codex`,
};
