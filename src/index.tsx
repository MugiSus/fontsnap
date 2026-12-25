import { render } from 'solid-js/web';
import '@fontsource-variable/arimo';
import '@fontsource-variable/inter';
import '@fontsource/libertinus-sans/700.css';
import './styles/global.css';
import { App } from './App.tsx';

const root = document.getElementById('root');
if (root) {
  render(() => <App />, root);
}
