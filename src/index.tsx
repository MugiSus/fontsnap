import { lazy, Suspense } from 'solid-js';
import { render } from 'solid-js/web';
import '@fontsource-variable/arimo';
import '@fontsource-variable/inter';
import '@fontsource/libertinus-sans/700.css';
import './styles/global.css';
import { App } from './App.tsx';

const isDevPromoRoute =
  import.meta.env.DEV &&
  (window.location.pathname.startsWith('/promo') ||
    new URLSearchParams(window.location.search).has('promo'));

const PromoStudio = import.meta.env.DEV
  ? lazy(() =>
      import('./promo/PromoStudio.tsx').then((m) => ({
        default: m.PromoStudio,
      })),
    )
  : null;

const root = document.getElementById('root');
if (root) {
  if (isDevPromoRoute && PromoStudio) {
    render(
      () => (
        <Suspense>
          <PromoStudio />
        </Suspense>
      ),
      root,
    );
  } else {
    render(() => <App />, root);
  }
}
