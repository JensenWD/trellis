import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { inTauri } from './api.ts';
import { applySavedPanes } from './panes.tsx';
import { IS_MAC } from './ui.tsx';
// Bundled with the app (SIL Open Font License): nothing is fetched at run time.
import '@fontsource-variable/geist/wght.css';
import '@fontsource-variable/geist/wght-italic.css';
import '@fontsource-variable/geist-mono/wght.css';
import './styles.css';

// The window has no title bar of its own on a Mac (tauri.conf.json): the
// tab strip is the title bar, with the window buttons inset at its left.
if (inTauri && IS_MAC) document.documentElement.classList.add('titlebar-overlay');
applySavedPanes();
createRoot(document.getElementById('root')!).render(<App />);
