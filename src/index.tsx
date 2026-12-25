import { render } from 'solid-js/web';
import './styles/global.css';
import { App } from './App.tsx';

const root = document.getElementById('root');
if (root) {
  render(() => <App />, root);
}
