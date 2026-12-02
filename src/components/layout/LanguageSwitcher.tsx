import React from 'react';
import { useLanguage } from '../../i18n/LanguageContext';

export const LanguageSwitcher: React.FC = () => {
  const { language, setLanguage } = useLanguage();
  return (
    <div
      role="group"
      aria-label={language === 'hr' ? 'Odabir jezika' : 'Language selector'}
      className="inline-flex items-center rounded-lg border border-hairline bg-canvas-warm p-0.5 text-[11px] font-semibold"
    >
      <button
        type="button"
        onClick={() => setLanguage('hr')}
        aria-pressed={language === 'hr'}
        className={`px-2 py-1 rounded-md transition-colors ${
          language === 'hr' ? 'bg-ink text-white shadow-subtle' : 'text-ink-muted hover:text-ink'
        }`}
      >
        HR
      </button>
      <button
        type="button"
        onClick={() => setLanguage('en')}
        aria-pressed={language === 'en'}
        className={`px-2 py-1 rounded-md transition-colors ${
          language === 'en' ? 'bg-ink text-white shadow-subtle' : 'text-ink-muted hover:text-ink'
        }`}
      >
        EN
      </button>
    </div>
  );
};
