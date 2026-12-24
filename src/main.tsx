import { render } from 'preact';
import { ClientApp } from './ui/ClientApp';
import './styles.css';

// Cliente da API do servidor central (ID-087): nada de cofre nem IndexedDB neste fluxo. As telas legadas (src/ui/App.tsx,
// com cofre e sincronização) seguem no repositório até o PR 9, mas não são montadas aqui.
const root = document.getElementById('app');

if (!window.isSecureContext) {
  if (root) root.textContent = 'Este navegador não é compatível. Abra pelo endereço HTTPS no Chrome ou Safari atualizado.';
} else {
  if (root) render(<ClientApp />, root);

  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}
