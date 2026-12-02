import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { applySavedPanes } from './panes.tsx';
import './styles.css';

applySavedPanes();
createRoot(document.getElementById('root')!).render(<App />);
