import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { followHost } from '@/host';
import i18n from '@/i18n';
import '@/styles/global.scss';
import { App } from './App';

followHost((language) => {
  document.documentElement.lang = language;
  if (i18n.language !== language) void i18n.changeLanguage(language);
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
