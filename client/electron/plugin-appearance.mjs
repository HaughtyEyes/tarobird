import { PLUGIN_THEME_TOKENS } from './contract.mjs';

/** Sends the App's resolved colours and fonts, including the person's palette
 * and the resolved system mode, whenever they change. */
export function publishPluginAppearance(send) {
  addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement, system = matchMedia('(prefers-color-scheme: dark)');
    let previous;
    const publish = () => {
      const { theme, palette } = root.dataset;
      if (!['system', 'light', 'dark'].includes(theme) || !palette) return;
      const style = getComputedStyle(root);
      const buttons = palette === 'mono' ? { 'primary-bg': 'mono-control-bg', 'primary-hover': 'mono-control-hover', 'on-primary': 'mono-control-ink' } : {};
      const tokens = Object.fromEntries(PLUGIN_THEME_TOKENS.map(key => [key, style.getPropertyValue(`--${buttons[key] ?? key}`).trim()]));
      const value = { theme: theme === 'system' ? (system.matches ? 'dark' : 'light') : theme, palette, tokens };
      const signature = JSON.stringify(value);
      if (!tokens.bg || signature === previous) return;
      previous = signature;
      send(value);
    };
    const observer = new MutationObserver(publish);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-palette', 'data-mono-accent', 'lang', 'class', 'style'] });
    system.addEventListener('change', publish);
    addEventListener('pagehide', () => { observer.disconnect(); system.removeEventListener('change', publish); }, { once: true });
    publish();
  }, { once: true });
}
