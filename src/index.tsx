import { render } from 'solid-js/web';
import '@fontsource-variable/arimo';
import '@fontsource-variable/inter';
import './styles/global.css';
import { App } from './App.tsx';

const root = document.getElementById('root');
if (root) {
  render(() => <App />, root);
}
