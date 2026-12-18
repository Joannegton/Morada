import { render } from 'preact';
import { openDatabase } from './db/database';
import { App } from './ui/App';
import './styles.css';

const root = document.getElementById('app');

if (!window.isSecureContext || !crypto?.subtle || !('indexedDB' in window)) {
  if (root) root.textContent = 'Este navegador não é compatível. Abra pelo endereço HTTPS no Chrome ou Safari atualizado.';
} else {
  openDatabase()
    .then((db) => {
      if (root) render(<App db={db} />, root);
    })
    .catch(() => {
      if (root) root.textContent = 'Não foi possível abrir o armazenamento. Saia da aba anônima e tente de novo.';
    });

  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}
