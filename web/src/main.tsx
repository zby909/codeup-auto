import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { ConfirmDialogHost } from './components/ConfirmDialogHost';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <ConfirmDialogHost />
  </StrictMode>
);
