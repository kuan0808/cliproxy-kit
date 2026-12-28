"""TEMPORARY. A real Claude Code with the band, in a real Windows console, through the proxy at PROXY_URL."""
import html, json, os, re, subprocess, sys, threading, time
import pyte, winpty
HOME, OUT, URL, KEY, MODEL = (os.environ[k] for k in ('CHECK_HOME', 'OUT', 'PROXY_URL', 'PROXY_KEY', 'MODEL'))
KIT = os.path.realpath(os.path.join(os.path.dirname(__file__), '..', '..'))
CLAUDE = os.path.join(os.environ['USERPROFILE'], '.local', 'bin', 'claude.exe')
os.makedirs(OUT, exist_ok=True)
WORK = os.path.join(HOME, 'dev', 'web-app')
subprocess.run(['git', 'init', '-q', WORK], check=True)
subprocess.run(['git', '-C', WORK, 'remote', 'add', 'origin', 'https://github.com/example/web-app.git'])
env = {k: v for k, v in os.environ.items() if not re.match(r'(?i)^(CLAUDE|ANTHROPIC|GITHUB_|ACTIONS_|CI$|HOME$|LANG|LC_)', k)}
env.update(USERPROFILE=HOME, ANTHROPIC_BASE_URL=URL, ANTHROPIC_AUTH_TOKEN=KEY, ANTHROPIC_MODEL=MODEL,
           CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1', DISABLE_AUTOUPDATER='1', CLAUDE_CODE_PROMPT_CACHE_TTL='1h')
os.makedirs(os.path.join(HOME, '.claude'), exist_ok=True)
trusted = {'hasTrustDialogAccepted': True, 'hasCompletedProjectOnboarding': True}
with open(os.path.join(HOME, '.claude.json'), 'w') as f:
    json.dump({'hasCompletedOnboarding': True, 'theme': 'dark', 'projects': {WORK.replace('\\', '/'): trusted, WORK: trusted}}, f)
for args in (['plugin', 'marketplace', 'add', KIT], ['plugin', 'install', 'quota-band@cliproxy-kit']):
    p = subprocess.run([CLAUDE, *args], env=env, capture_output=True, text=True, encoding='utf-8', timeout=120)
    print(args, p.returncode, p.stdout[-300:], p.stderr[-300:], flush=True)

COLS, ROWS = 118, 36
NAMED = {'black': '#000', 'red': '#c33', 'green': '#4a4', 'brown': '#b90', 'blue': '#57c', 'magenta': '#b5b', 'cyan': '#3bb', 'white': '#ddd'}


def color(c, default):
    return default if c == 'default' else '#' + c if re.fullmatch('[0-9a-f]{6}', c) else NAMED.get(c.replace('bright', ''), default)


def draw(screen, name):
    rows = []
    for y in range(ROWS):
        row, x = '', 0
        while x < COLS:
            c = screen.buffer[y][x]
            fg, bg = color(c.fg, '#ddd'), color(c.bg, '#151515')
            if c.reverse:
                fg, bg = bg, fg
            wide = x + 1 < COLS and screen.buffer[y][x + 1].data == ''
            row += f'<span style="color:{fg};background:{bg};width:{2 if wide else 1}ch;{"font-weight:bold" if c.bold else ""}">{html.escape(c.data)}</span>'
            x += 2 if wide else 1
        rows.append(row)
    with open(os.path.join(OUT, name + '.html'), 'w', encoding='utf-8') as f:
        f.write('<!doctype html><meta charset=utf-8><style>*{margin:0}pre{display:inline-block;padding:12px;background:#151515;'
                'font:13px/20px Cascadia Mono,Consolas,monospace}span{display:inline-block;height:20px;overflow:hidden;vertical-align:top}</style><pre>'
                + '\n'.join(rows) + '</pre>')
    with open(os.path.join(OUT, name + '.txt'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(screen.display))


def session(name, more):
    screen = pyte.Screen(COLS, ROWS)
    stream = pyte.Stream(screen)
    pty = winpty.PtyProcess.spawn(f'"{CLAUDE}"', cwd=WORK, env={**env, **more}, dimensions=(ROWS, COLS))
    lock = threading.Lock()

    def reader():
        while True:
            try:
                got = pty.read(65536)
            except (EOFError, OSError):
                return
            with lock:
                stream.feed(got)
    threading.Thread(target=reader, daemon=True).start()

    def text():
        with lock:
            return '\n'.join(screen.display)

    def wait(pattern, seconds):
        end = time.time() + seconds
        while time.time() < end:
            if re.search(pattern, text()):
                return True
            time.sleep(0.3)
        print('NOT SEEN', pattern, flush=True)
        return False
    for _ in range(3):
        time.sleep(6)
        if re.search(r'(?i)trust|press enter|security notes', text()):
            pty.write('\r')
    draw(screen, name + '-1-start')
    pty.write('Fix the login page')
    time.sleep(1)
    pty.write('\r')
    wait(r'(?m)^\W*hi\s*$', 40)
    time.sleep(12)
    draw(screen, name + '-2-reply')
    print(text(), flush=True)
    pty.write('/quota')
    time.sleep(2)
    pty.write('\r')
    time.sleep(4)
    draw(screen, name + '-3-quota')
    print(text(), flush=True)
    pty.terminate(force=True)


session('band-en', {})
session('band-zh-TW', {'LANG': 'zh_TW.UTF-8'})
