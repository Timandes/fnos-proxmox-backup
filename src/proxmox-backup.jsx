import React from 'react';
import {createRoot} from 'react-dom/client';
import {BackupApp} from './proxmox-backup-app.jsx';
createRoot(document.getElementById('root')).render(<BackupApp/>);
