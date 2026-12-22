import type { TFunction } from 'i18next';
import type { PolicyEditor } from './hooks/usePolicyEditor';
import { problemLine, problemsByField, shownProblems } from './settingsFields';
import { failureText } from './usageFormat';

/** The same result follows the editor to any view. */
export function settingsNotice(t: TFunction, editor: PolicyEditor) {
  const { save, schema, history, verdict, failure } = editor;
  if (failure && !('sent' in save)) return failureText(t, failure);
  if (save.phase === 'failed') return failureText(t, save.failure);
  if (save.phase !== 'idle' && save.phase !== 'rejected')
    return t(`quota_settings.write_${save.phase}`);
  if (editor.checkFailure) return t('quota_settings.check_failed');
  const rejected = schema?.active.rejection;
  if (rejected && (save.phase === 'rejected' || !editor.dirty || !schema?.active.file))
    return t('quota_settings.write_rejected', {
      reason: problemLine(t, rejected, schema?.fields, {
        sources: schema.active.file?.fallback_map,
        max: history?.draft.recovery.max_rest_minutes,
      }),
    });
  if (verdict?.errors.length && history) {
    const problems = problemsByField(verdict.errors, history.draft);
    if (shownProblems(problems, history.draft, editor.waiting).size)
      return t('quota_settings.state_invalid');
  }
  return editor.dirty ? t('quota_settings.state_dirty') : '';
}
