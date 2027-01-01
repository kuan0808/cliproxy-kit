/**
 * Where somebody looks for help: how to read the page, what happens when quota runs out, and how
 * each tool on this computer is set up. Nothing here changes a setting. Every command comes from
 * localExamples.ts, and none holds a key or an address of his.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconChevronDown } from '@/components/ui/icons';
import { cacheTtlFragment, geminiEnv, POOL_ASK, POWERSHELL, SHELL } from '../../localExamples';
import { sentences } from '../../settingsFields';
import { Layer } from '../Layer';
import { HELP_BUTTON } from './goto';
import { Grip } from './pieces';
import page from './settings.module.scss';
import styles from './help.module.scss';

const COPIED_MS = 2500;
/** The words name the keys of a Mac. */
const keysHere = (text: string) =>
  /Mac|iPhone|iPad/.test(navigator.platform) ? text : text.replace('⌘', 'Ctrl+');

function Copy({ text }: { text: string }) {
  const { t } = useTranslation();
  const [said, setSaid] = useState<'copied' | 'copy_pick' | null>(null);
  const code = useRef<HTMLElement>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    let how: 'copied' | 'copy_pick' = 'copied';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (!code.current) return;
      getSelection()?.selectAllChildren(code.current);
      how = 'copy_pick';
    }
    setSaid(how);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSaid(null), COPIED_MS);
  };
  return (
    <div className={styles.copy}>
      <pre tabIndex={0}>
        <code ref={code}>{text}</code>
      </pre>
      <button type="button" onClick={copy}>
        <span role="status">{keysHere(t(`quota_help.${said ?? 'copy'}`))}</span>
      </button>
    </div>
  );
}

/** Closed at first. The browser closes the others when one opens, for they share a name. */
const Tool = ({ name, children }: { name: string; children: ReactNode }) => (
  <details className={styles.tool} name="quota-help-tools">
    <summary>
      <strong>{name}</strong>
      <IconChevronDown size={14} aria-hidden="true" />
    </summary>
    <div>{children}</div>
  </details>
);

export function Help({ anchor, onClose }: { anchor?: HTMLElement | null; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const say = (key: string) => t(`quota_help.${key}`);
  /** Keys are told to those who have them. */
  const typing = matchMedia('(hover: hover) and (pointer: fine)').matches;
  const withKeys = (key: string) =>
    sentences(i18n.resolvedLanguage, [say(key), typing ? keysHere(say(`${key}_keys`)) : '']);
  /** The ring and the gray column, where the page has room to draw them. */
  const drawn = (mark: string) => !!document.querySelector(`[${mark}]`)?.getClientRects().length;
  const zone = drawn('data-zone');
  const ring = drawn('data-ring');
  /** Its commands are for the computer that shows the page. */
  const windows = /^Win/.test(navigator.platform);
  const commands = windows ? POWERSHELL : SHELL;
  const keys = commands.poolKeys(say('fill_url'), say('fill_key'));
  return (
    <Layer
      kind="sheet"
      label={t('quota_choice.help')}
      closeLabel={t('quota_choice.close')}
      anchor={anchor}
      onClose={onClose}
    >
      <div className={styles.help}>
        <section>
          <h3>{say('how')}</h3>
          <dl className={styles.legend}>
            <div>
              <dt>
                <em className={styles.tag}>{t('quota_choice.tag_first')}</em>
              </dt>
              <dd>{say('how_first')}</dd>
            </div>
            <div>
              <dt>
                <span className={styles.bars}>
                  <i />
                  <i />
                </span>
              </dt>
              <dd>{say('how_bars')}</dd>
            </div>
            {ring && (
              <div>
                <dt>
                  <span className={styles.ring} />
                </dt>
                <dd>{say('how_ring')}</dd>
              </div>
            )}
            {zone && (
              <div>
                <dt>
                  <span className={styles.zone} />
                </dt>
                <dd>{say('how_zone')}</dd>
              </div>
            )}
            <div>
              <dt>
                <Grip />
              </dt>
              <dd>{withKeys('how_drag')}</dd>
            </div>
          </dl>
          <p>{withKeys('how_undo')}</p>
        </section>
        <section>
          <h3>{say('runs')}</h3>
          <ol>
            {[1, 2, 3, 4].map((n) => (
              <li key={n}>{say(`runs_${n}`)}</li>
            ))}
          </ol>
          <p>{say('runs_press')}</p>
        </section>
        <section>
          <h3>{say('tools')}</h3>
          <div className={styles.tools}>
            <Tool name={say('t_claude')}>
              <ol>
                <li>{say('t_claude_1')}</li>
                <li>{say('t_claude_2')}</li>
                <li>{say('t_claude_3')}</li>
              </ol>
              <p>{say('t_cache')}</p>
              <Copy text={cacheTtlFragment('1h')} />
              <p>{say('t_prompt')}</p>
            </Tool>
            <Tool name={say('t_pool')}>
              <ol>
                <li>
                  {say(windows ? 't_install_windows' : 't_install')}
                  <Copy text={commands.poolInstall} />
                </li>
                <li>
                  {say('t_keys')}
                  <Copy text={keys} />
                </li>
                <li>
                  {say('t_ask')}
                  <Copy text={POOL_ASK} />
                </li>
              </ol>
            </Tool>
            <Tool name={say('local_codex')}>
              <ol>
                <li>
                  {say(windows ? 'local_codex_1_windows' : 'local_codex_1')}
                  <Copy text={commands.sessionInstall} />
                </li>
                <li>
                  {say('t_keys')}
                  <Copy text={keys} />
                </li>
                <li>
                  {say('local_codex_3')}
                  <Copy text={commands.sessionCodex} />
                </li>
                <li>{say('local_codex_4')}</li>
              </ol>
              <p>{say('local_codex_undo')}</p>
              <Copy text={commands.sessionRemove} />
            </Tool>
            <Tool name={say('t_gemini')}>
              <ol>
                <li>
                  {say('t_gemini_1')}
                  <Copy text={geminiEnv(say('fill_url'), say('fill_key'))} />
                </li>
                <li>{say('t_gemini_2')}</li>
                <li>{say('t_gemini_3')}</li>
              </ol>
            </Tool>
          </div>
        </section>
      </div>
    </Layer>
  );
}

/** Opens it from the top of the page, whatever could be read. */
export function HelpButton() {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        id={HELP_BUTTON}
        type="button"
        className={page.help}
        aria-haspopup="dialog"
        onClick={(event) => setAnchor(event.currentTarget)}
      >
        <svg viewBox="0 0 18 18" width="17" height="17" aria-hidden="true">
          <circle cx="9" cy="9" r="7.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M7 7.2a2 2 0 1 1 2.9 1.8c-.6.3-.9.7-.9 1.4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="9" cy="12.7" r="0.95" fill="currentColor" />
        </svg>
        {t('quota_choice.help')}
      </button>
      {anchor && <Help anchor={anchor} onClose={() => setAnchor(null)} />}
    </>
  );
}
