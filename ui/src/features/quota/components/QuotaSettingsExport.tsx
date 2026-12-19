/**
 * Settings' two exports: a backup of the plugin settings as the proxy's file holds them, read from
 * the proxy when asked, and the draft as a policy. Each shows its YAML with where it goes and what
 * to check after; neither saves anything (docs/architecture.md, "The page").
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, failureOf, quotaPilotApi } from '@/services/api';
import type { QuotaPilotPolicyStatus } from '@/types';
import type { PolicyEditor } from '../hooks/usePolicyEditor';
import { backupYaml, draftYaml, FLAT_FIELDS, pluginSettings } from '../settingsExport';
import { sentences } from '../settingsFields';
import { flagText } from '../settingsSaveText';
import { failureText } from '../usageFormat';
import styles from './QuotaSettings.module.scss';

export type ExportKind = 'backup' | 'draft';

type Backup =
  | { status: 'reading' }
  | { status: 'read'; keys: string[]; yaml: string }
  | { status: 'failed'; why: string };

/** The backup, read from the proxy each time the panel opens, so it is the file as it is now. */
function useBackup(): Backup {
  const { t } = useTranslation();
  const [backup, setBackup] = useState<Backup>({ status: 'reading' });
  useEffect(() => {
    let disposed = false;
    quotaPilotApi
      .getPluginSettings()
      .then((subtree) => {
        if (disposed) return;
        setBackup({
          status: 'read',
          keys: Object.keys(pluginSettings(subtree)),
          yaml: backupYaml(subtree),
        });
      })
      .catch((err: unknown) => {
        if (disposed) return;
        // A 404 the proxy names is a file without the stanza; a bare one, a proxy without the route.
        const why =
          err instanceof ApiError && err.status === 404
            ? t(
                err.fromPlugin
                  ? 'quota_settings.backup_no_stanza'
                  : 'quota_settings.backup_no_route'
              )
            : failureText(t, failureOf(err));
        setBackup({ status: 'failed', why });
      });
    return () => {
      disposed = true;
    };
  }, [t]);
  return backup;
}

/** One YAML document with Copy, Download when given, and Close; Close alone while there is none. */
function Actions({
  yaml,
  download,
  onClose,
}: {
  yaml: string | null;
  download?: { file: string; label: string };
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [copy, setCopy] = useState<{ yaml: string; how: 'copied' | 'selected' } | null>(null);
  const copied = copy?.yaml === yaml ? copy.how : '';
  const text = useRef<HTMLPreElement>(null);
  const copyOut = async (yaml: string) => {
    try {
      await navigator.clipboard.writeText(yaml);
      setCopy({ yaml, how: 'copied' });
    } catch {
      // No clipboard on an http page from another machine: select it for the system's copy.
      const selection = window.getSelection();
      if (text.current && selection) {
        selection.selectAllChildren(text.current);
        setCopy({ yaml, how: 'selected' });
      }
    }
  };
  const save = (yaml: string, file: string) => {
    const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <>
      {yaml !== null && (
        <pre ref={text} className={styles.yaml} tabIndex={0}>
          {yaml}
        </pre>
      )}
      <div className={styles.buttons}>
        {yaml !== null && (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void copyOut(yaml)}
            >
              {copied === 'copied'
                ? t('quota_settings.export_copied')
                : t('quota_settings.export_copy')}
            </button>
            {download && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => save(yaml, download.file)}
              >
                {download.label}
              </button>
            )}
          </>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
          {t('quota_settings.export_close')}
        </button>
        {copied === 'selected' && (
          <span className={styles.muted} role="status">
            {t('quota_settings.export_selected')}
          </span>
        )}
      </div>
    </>
  );
}

function BackupBody({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const backup = useBackup();
  const actions = (yaml: string | null) => (
    <Actions
      yaml={yaml}
      download={{ file: 'quota-pilot-backup.yaml', label: t('quota_settings.backup_download') }}
      onClose={onClose}
    />
  );
  if (backup.status !== 'read')
    return (
      <>
        <p className={backup.status === 'failed' ? styles.warn : styles.muted} role="status">
          {backup.status === 'failed'
            ? t('quota_settings.backup_failed', { why: backup.why })
            : t('quota_settings.backup_reading')}
        </p>
        {actions(null)}
      </>
    );
  return (
    <>
      <p>
        {sentences(i18n.resolvedLanguage, [
          backup.keys.length > 0
            ? t('quota_settings.backup_read', {
                keys: backup.keys.join(t('quota_usage.list_separator')),
              })
            : t('quota_settings.backup_read_none'),
          t('quota_settings.backup_rollback'),
        ])}
      </p>
      <p className={styles.muted}>{t('quota_settings.backup_left_out')}</p>
      {actions(backup.yaml)}
    </>
  );
}

function DraftBody({
  editor,
  status,
  onClose,
}: {
  editor: PolicyEditor;
  status: QuotaPilotPolicyStatus | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const draft = editor.history!.draft;
  const verdict = editor.verdict;
  // The file loader runs the same compiler, so whatever it turns away here it turns away there,
  // a list this build only stages included.
  const problems = verdict?.errors.length ?? 0;
  const flat = status?.mode === 'legacy' || (status?.ignoredFields.length ?? 0) > 0;
  const version = editor.schema?.pluginVersion ?? '';
  const failure = editor.checkFailure;
  // While the four fields run, the draft started from their conversion: what to know about it.
  const flags = editor.schema?.active.converted?.flags ?? [];
  const checked = failure
    ? t('quota_settings.draft_check_failed', { why: failureText(t, failure) })
    : !verdict
      ? t('quota_settings.draft_checking')
      : problems > 0
        ? t('quota_settings.draft_turned_away', { count: problems })
        : t('quota_settings.draft_check', {
            running: t('quota_settings.surface_policy', { digest: verdict.digest.slice(0, 8) }),
          });
  return (
    <>
      <p>
        {sentences(i18n.resolvedLanguage, [
          t('quota_settings.draft_where'),
          flat
            ? t('quota_settings.draft_flat', {
                fields: FLAT_FIELDS.join(t('quota_usage.list_separator')),
              })
            : '',
          version ? t('quota_settings.draft_version', { version }) : '',
        ])}
      </p>
      <p className={problems > 0 || failure ? styles.warn : undefined}>
        {sentences(i18n.resolvedLanguage, [checked, t('quota_settings.draft_reload')])}
      </p>
      {editor.from === 'legacy' && flags.length > 0 && (
        <>
          <p>{t('quota_settings.draft_converted')}</p>
          <ul className={styles.convertNotes}>
            {flags.map((flag, at) => (
              <li key={at} className={flag.blocking ? styles.warn : undefined}>
                {flagText(t, flag)}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className={styles.muted}>{t('quota_settings.export_saves_nothing')}</p>
      <Actions yaml={draftYaml(draft)} onClose={onClose} />
    </>
  );
}

/** One export, below the action bar, until closed. */
export function ExportPanel({
  kind,
  editor,
  status,
  onClose,
}: {
  kind: ExportKind;
  editor: PolicyEditor;
  status: QuotaPilotPolicyStatus | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const title = t(
    kind === 'backup' ? 'quota_settings.export_backup' : 'quota_settings.export_draft'
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => heading.current?.focus(), [kind]);
  return (
    <div className={styles.confirm} role="group" aria-label={title}>
      <h3 ref={heading} className={styles.exportTitle} tabIndex={-1}>
        {title}
      </h3>
      {kind === 'backup' ? (
        <BackupBody onClose={onClose} />
      ) : (
        <DraftBody editor={editor} status={status} onClose={onClose} />
      )}
    </div>
  );
}
