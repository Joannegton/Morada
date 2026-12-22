import { render } from 'preact';
import { DB_NAME, openDatabase } from './db/database';
import { openErrorMessage } from './ui/boot';
import { App } from './ui/App';
import './styles.css';

const root = document.getElementById('app');

if (!window.isSecureContext || !crypto?.subtle || !('indexedDB' in window)) {
  if (root) root.textContent = 'Este navegador não é compatível. Abra pelo endereço HTTPS no Chrome ou Safari atualizado.';
} else {
  openDatabase(DB_NAME, {
    onBlocked: () => {
      if (root) root.textContent = 'Feche as outras janelas do app para atualizar.';
    },
  })
    .then((db) => {
      if (!root) return;
      root.textContent = ''; // remove o aviso de onBlocked, se houve
      render(<App db={db} />, root);
    })
    .catch((e: unknown) => {
      if (root) root.textContent = openErrorMessage(e);
    });

  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}
