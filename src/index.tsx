import { render } from 'solid-js/web';
import './styles/global.css';
import { App } from './App.tsx';

/**
 * Load Inter (weights 100..900, glyphs `1235689RB`) under an isolated @font-face
 * family name so Google Fonts map loads for `Inter` at individual weights cannot
 * shadow or override the weight selector buttons via CSS weight-matching rules.
 */
function loadWeightSelectorFont(): void {
  const url =
    'https://fonts.googleapis.com/css2?family=Inter:wght@100..900&text=1235689RB&display=swap';
  void fetch(url)
    .then((res) => (res.ok ? res.text() : ''))
    .then((css) => {
      if (!css) return;
      const aliased = css.replace(
        /font-family:\s*'Inter'/g,
        "font-family: 'FontSnapWeightUI'",
      );
      const style = document.createElement('style');
      style.textContent = aliased;
      document.head.appendChild(style);
    })
    .catch(() => {
      // Fall back to system ui-sans-serif if offline
    });
}

loadWeightSelectorFont();

const root = document.getElementById('root');
if (root) {
  render(() => <App />, root);
}
