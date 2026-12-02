import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { applySavedPanes } from './panes.tsx';
// Bundled with the app (SIL Open Font License): nothing is fetched at run time.
import '@fontsource-variable/geist/wght.css';
import '@fontsource-variable/geist/wght-italic.css';
import '@fontsource-variable/geist-mono/wght.css';
import './styles.css';

applySavedPanes();
createRoot(document.getElementById('root')!).render(<App />);
