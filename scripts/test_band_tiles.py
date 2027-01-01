"""Exercise the actual AbovePrompt and Pane trees with synthetic quota and turns."""
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / 'scripts/dev/band-lab'


def draw(source, jobs):
    """Use just the drawing harness, with no user settings, service or keys."""
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp) / 'home'
        config = home / '.claude'
        config.mkdir(parents=True)
        mod = Path(tmp) / 'mod'
        shutil.copytree(source, mod, ignore=shutil.ignore_patterns('tests', 'node_modules'))
        tests = mod / 'tests'
        tests.mkdir()
        scenes = (LAB / 'scenes.ts').read_text()
        if json.loads((mod / '.claude-plugin/plugin.json').read_text())['version'] == '0.4.1':
            scenes = '\n'.join(
                "    fallback_map: { claude: 'codex:gpt-6.3-astra' }," if 'fallback_map:' in line else line
                for line in scenes.splitlines() if 'fallback: {' not in line
            )
        (tests / 'scenes.ts').write_text(scenes)
        (tests / 'jobs.ts').write_text('export const jobs: any[] = ' + json.dumps(jobs))
        shutil.copyfile(LAB / 'draw.ts', tests / 'draw.test.ts')
        env = dict(PATH=os.environ['PATH'], HOME=str(home), TMPDIR=tmp, TZ='Asia/Taipei',
                   CLAUDE_CONFIG_DIR=str(config), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
                   DISABLE_AUTOUPDATER='1', LANG='en_US.UTF-8')
        child = subprocess.run(['claude', 'plugin', 'test', '.'], cwd=mod, env=env,
                               capture_output=True, text=True, timeout=180)
        lines = (child.stdout + '\n' + child.stderr).splitlines()
        failures = [line for line in lines if not line.startswith('drawn ')]
        if child.returncode or any(x.startswith('no control') for x in failures):
            raise RuntimeError('\n'.join(failures)[:3000])
        trees = {key: json.loads(data) for _, key, data in
                 (line.split(' ', 2) for line in lines if line.startswith('drawn '))}
        missing = {job['id'] for job in jobs} - trees.keys()
        if missing:
            raise RuntimeError(f'No drawings for {missing}: {failures[:5]}')
        return trees


def words(tree):
    if isinstance(tree, str):
        return tree
    if not isinstance(tree, dict):
        return ''
    if tree['type'] == 'Button' and tree['props'].get('label'):
        return '[' + tree['props']['label'] + ']'
    return ''.join(words(child) for child in tree.get('children', []))


def balance_colors(tree):
    if isinstance(tree, dict):
        if tree['type'] == 'Text' and words(tree).startswith('剩 '):
            yield words(tree), tree['props']['color']
        for child in tree.get('children', []):
            yield from balance_colors(child)


if __name__ == '__main__':
    views = [('terminal', n) for n in [60, 80, 120, 140, 200]] + [('desktop', 60), ('desktop', 100)]
    checks = {
        'glance': ['k•••', 'Max 5x', '剩 25%', '剩 64%', '已用 18%', 'high', '快取',
                   '剩 90% / 400%', 'p0•••', '恢復', '收合', '今天', ':46 重設'],
        'working': ['Max 5x', '剩 25%', '剩 64%', '已用 18%', '快取', '剩 90% / 400%'],
        'next': ['剩 8%', '剩 62%', 'p0••• 可接手'],
        'priced': ['184k', 'API 估價 $1.47', '交接'],
        'menu': ['換到 p0•••', 'Pro', '剩 80%', '剩 26%', 'Codex', '取消'],
        'used-up-ask': ['沿用 Opus 5.6', '改用 gpt-6.3-astra', '重送', '換回 Opus 5.6'],
        'manual-short': ['取消', '改用 gpt-6.3-astra', '換回 Opus 5.6'],
        'replaced': ['換回 Opus 5.6', 'gpt-6.3-astra', '快取命中率'],
        'fraction': ['剩 <1%', '剩 64%'],
        'boundary': ['剩 30%', '剩 70%'],
        'duplicate': ['剩 90% / 400%'],
        'unknown': ['讀數不完整'],
        'stale': ['資料過時', '45 分鐘前'],
        'fable': ['每週', 'Fable', '剩 76%'],
        'blocked-five': ['剩 76%', '5 小時額度已用完', '今天', ':46 重設'],
        'blocked-family': ['剩 0%', '每週 Fable', '剩 76%', '每週額度已用完'],
        'near': ['額度偏低', '剩 8%', '剛剛'],
        'extended': ['30 天', '剩 11%'],
        'fold': ['剩 25%', '剩 64%', 'Opus 5.6'],
        'fold-next': ['剩 8%', 'p0••• 可接手'],
        'fold-replaced': ['gpt-6.3-astra', '換回 Opus 5.6'],
        'fold-imminent': ['下一輪可能使用 p0•••', '剩 0%'],
        'fold-stale': ['剩 25%', '資料過時'],
        'fold-blocked-family': ['剩 76%', '每週額度已用完'],
        'collapse': ['收合', '剩 25%', '每週', '剩 64%', '快取', '剩 90% / 400%'],
        'paid': ['可能產生額外費用', '優先使用 k•••'],
        'pane': ['剩 25%', '剩 26%', '剩 0%', '剩 79%', '每週額度已用完', '184k / 1M', '59 分鐘', '建議交接'],
    }
    jobs = [dict(id=f'{scene}-{surface}-{width}', scene=scene.removeprefix('fold-'), lang='zh-TW', surface=surface,
                 press=['view-line'] if scene.startswith('fold-') else [],
                 cols=48 if scene in ('pane', 'blocked-five') and surface == 'terminal' else width)
            for scene in checks for surface, width in views]
    trees = draw(ROOT / 'mod', jobs)
    for job in jobs:
        name = job['id']
        scene = ('fold-' if job['press'] else '') + job['scene']
        text = words(trees[name]).replace('\u00a0', ' ')
        for expected in checks[scene]:
            assert expected.replace(' ', '') in text.replace(' ', ''), (name, expected, text)
        if scene == 'menu':
            assert text.count('重設') >= 4, (name, text)  # two chooser clocks plus the current pair
        if scene == 'pane':
            assert '沒有此限制' in text, (name, text)
        if scene == 'priced':
            assert '$0.04' in text, (name, text)
        if scene in ('used-up-ask', 'manual-short'):
            for required in ('OpenAI', '後續訊息', '完整對話', '工具資料', '背景請求', '快取'):
                assert required in text, (name, required, text)
            assert text.index(checks[scene][0]) < text.index('改用 gpt-6.3-astra'), (name, text)
        if scene == 'fold-imminent':
            assert text.count('p0•••') == 1, (name, text)
        if scene == 'fold':
            assert not any(v in text for v in ('上下文', '快取', '合計', '恢復')), (name, text)
            if job['surface'] == 'terminal':
                bars = re.findall('[━╸─]+', text)
                assert len(bars) == 2 and len(bars[0]) == len(bars[1]), (name, text)
                assert text.index('[更多]') < text.index('5 小時'), (name, text)
                assert 'backgroundColor' not in json.dumps(trees[name]), (name, text)
        if scene == 'fold-next' and job['surface'] == 'terminal':
            first = re.search('[━╸─]+', text).group()
            other = words(trees[name.replace('fold-next-', 'fold-')])
            assert first != re.search('[━╸─]+', other).group(), (name, text)
        if scene in ('glance', 'pane', 'fold', 'blocked-family', 'blocked-five'):
            colors = dict(balance_colors(trees[name]))
            if scene in ('blocked-family', 'blocked-five'):
                assert colors['剩 76%'] == colors['剩 0%'] == 'inactive', (name, colors)
            else:
                assert colors['剩 25%'] == colors['剩 64%'] == 'text', (name, colors)
            if scene == 'pane':
                assert colors['剩 79%'] == colors['剩 26%'] == 'inactive' and colors['剩 59%'] == colors['剩 76%'] == 'text', (name, colors)
        if scene == 'blocked-family':
            # The plugin host may use UTC. Both clocks must show the same future Sunday reset.
            clocks = re.findall(r'1/3週日(\d{2}:00)重設', text.replace(' ', ''))
            assert len(clocks) == 2 and clocks[0] == clocks[1], (name, text)
        if scene == 'glance':
            assert '可接手' not in text and '已用 75%' not in text, (name, text)
    print(f'Verified {len(jobs)} synthetic band views.')
