import { getCurrentWindow } from '@tauri-apps/api/window';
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
if (inTauri && IS_MAC) {
  const root = document.documentElement;
  root.classList.add('titlebar-overlay');
  // In full screen the window buttons are gone, and so is the room for them.
  const win = getCurrentWindow();
  const sync = () =>
    win
      .isFullscreen()
      .then((full) => root.classList.toggle('fullscreen', full))
      .catch(() => undefined);
  void sync();
  // At the first step of a resize and once it has settled, not for every
  // step of a drag.
  let timer = 0;
  void win
    .onResized(() => {
      if (!timer) void sync();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = 0;
        void sync();
      }, 150);
    })
    .catch(() => undefined);
}
applySavedPanes();
createRoot(document.getElementById('root')!).render(<App />);
