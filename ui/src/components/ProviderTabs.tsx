import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconFilterAll } from '@/components/ui/icons';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
  type ResolvedTheme,
} from '@/utils/providers';
import { scrollProviderTabs } from './providerTabsWheel';
import styles from './ProviderTabs.module.scss';

// The width of the fade at a strip's end that hides tabs, as ProviderTabs.module.scss draws it.
const FADE = 28;

export type ProviderTabsProps = {
  types: string[];
  counts: Record<string, number>;
  active: string;
  resolvedTheme: ResolvedTheme;
  onChange: (type: string) => void;
};

/**
 * 提供商过滤 tabs：水平排布，支持鼠标滚轮与触屏横向滚动。
 * 品牌色只出现在图标上，激活态是文字 + 2px 墨色下划线。
 */
export function ProviderTabs({
  types,
  counts,
  active,
  resolvedTheme,
  onChange,
}: ProviderTabsProps) {
  const { t } = useTranslation();
  const tabsRef = useRef<HTMLDivElement>(null);
  // Which ends of the strip hide tabs, so a cut-off tab fades instead of ending mid-word.
  const [hidden, setHidden] = useState('');

  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const onWheel = (event: WheelEvent) => scrollProviderTabs(strip, event);
    const measure = () => {
      const start = strip.scrollLeft > 1;
      const end = strip.scrollLeft < strip.scrollWidth - strip.clientWidth - 1;
      setHidden(start && end ? 'both' : start ? 'start' : end ? 'end' : '');
    };
    // The picked tab is kept in sight, a remembered one past the strip's end included, clear of
    // the fade. Only the strip scrolls, never the page.
    const reveal = () => {
      const picked = strip.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (picked) {
        const box = strip.getBoundingClientRect();
        const tab = picked.getBoundingClientRect();
        if (tab.left < box.left + FADE) strip.scrollLeft -= box.left + FADE - tab.left;
        else if (tab.right > box.right - FADE) strip.scrollLeft += tab.right - box.right + FADE;
      }
      measure();
    };
    // React delegates wheel events passively; use a local listener to prevent page scrolling.
    strip.addEventListener('wheel', onWheel, { passive: false });
    strip.addEventListener('scroll', measure, { passive: true });
    // Tabs widen once their font loads: the strip is measured again whenever a tab's size changes.
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reveal);
    resize?.observe(strip);
    strip.querySelectorAll('button').forEach((button) => resize?.observe(button));
    reveal();
    return () => {
      strip.removeEventListener('wheel', onWheel);
      strip.removeEventListener('scroll', measure);
      resize?.disconnect();
    };
  }, [active, types.length]);

  return (
    <div
      ref={tabsRef}
      className={styles.tabs}
      role="group"
      aria-label={t('auth_files.filter_all')}
      data-hidden={hidden || undefined}
    >
      {types.map((type) => {
        const isActive = active === type;
        const label = type === 'all' ? t('auth_files.filter_all') : getTypeLabel(t, type);
        const iconSrc = type === 'all' ? null : getAuthFileIcon(type, resolvedTheme);

        return (
          <button
            key={type}
            type="button"
            className={`${styles.tab} ${isActive ? styles.tabActive : ''}`}
            aria-pressed={isActive}
            onClick={() => onChange(type)}
          >
            {type === 'all' ? (
              <IconFilterAll className={styles.tabGlyph} size={15} />
            ) : (
              <span
                className={styles.tabIconWrap}
                style={
                  // 与 AI 提供商界面一致：Kimi 图标底座随主题切换颜色
                  isThemeSurfaceIconProvider(type)
                    ? { background: getThemeSurfaceIconBackground(resolvedTheme) }
                    : undefined
                }
              >
                {iconSrc ? (
                  <img src={iconSrc} alt="" className={styles.tabIcon} />
                ) : (
                  <span className={styles.tabIconFallback}>{label.slice(0, 1).toUpperCase()}</span>
                )}
              </span>
            )}
            <span className={styles.tabLabel}>{label}</span>
            <span className={styles.tabCount}>{counts[type] ?? 0}</span>
          </button>
        );
      })}
    </div>
  );
}
