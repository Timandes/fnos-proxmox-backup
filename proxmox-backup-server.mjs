import express from 'express';
import { fileURLToPath, pathToFileURL } from 'node:url';
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.get('/api/status', (_req,res) => res.json({mode:'demo',client:'未探测',connectsToPBS:false,cli:{state:'missing'}}));
  app.get('/api/targets',(_req,res)=>res.json({targets:[]}));
  app.get('/api/tasks',(_req,res)=>res.json({tasks:[]}));
  app.get('/api/shares',(_req,res)=>res.json({shares:[]}));
  app.get('/api/scheduling',(_req,res)=>res.json({available:false,reason:'credential_unavailable'}));
  app.use(express.static(fileURLToPath(new URL('./dist',import.meta.url))));
  return app;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(4173,'127.0.0.1',()=>console.log('http://127.0.0.1:4173'));
}
