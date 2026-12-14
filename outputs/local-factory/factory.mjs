import { readFileSync, mkdirSync, existsSync, writeFileSync, renameSync, rmSync, lstatSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
let close;
let startupMessage = 'The factory runtime could not load. Check the core log for the missing or incompatible component.';
try {
 const { ensureFleetConfig, checkLogins, launcherSettings, launcherDefaults, createShutdown } = await import('./launcher.mjs');
 let mimir, sindri, heimdall, publishedAccess;
 const accessFile = process.env.FACTORY_ACCESS_FILE;
 close = createShutdown({
   accessFile,
   ownsAccessFile: () => {
     if (!publishedAccess) return false;
     const current = lstatSync(accessFile, { bigint: true });
     return current.dev === publishedAccess.dev && current.ino === publishedAccess.ino;
   },
   services: () => [heimdall, sindri, mimir],
 });
 for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>void close().then(()=>process.exit(process.exitCode ?? 0)));
 const ecosystem = process.env.FACTORY_ECOSYSTEM_ROOT || fileURLToPath(new URL('../../work/ecosystem/', import.meta.url));
 const { startMimir } = await import(pathToFileURL(join(ecosystem,'mimir/apps/server/dist/start.js')).href);
 const { startServer, secretStoreFor } = await import(pathToFileURL(join(ecosystem,'sindri/apps/server/dist/boot.js')).href);
 const { SettingsStore } = await import(pathToFileURL(join(ecosystem,'sindri/apps/server/dist/settings.js')).href);
 const { startHeimdall } = await import('../heimdall/apps/server/main.mjs');
 startupMessage = 'The factory could not initialize its data directory or fleet configuration. Check the paths and permissions in the core log.';
 const root = process.env.FACTORY_DATA_DIR ? resolve(process.env.FACTORY_DATA_DIR) : fileURLToPath(new URL('../../work/local-factory/daily/', import.meta.url));
 const runtimeChoice = process.env.MIMIR_RUNTIME || 'fleet';
 mkdirSync(root, {recursive:true,mode:0o700});
 const fleetConfig = ensureFleetConfig(process.env, root, runtimeChoice);
 const bundled='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
 const codex=process.env.MIMIR_CODEX_BIN || (existsSync(bundled)?bundled:'codex');
 const claude=process.env.MIMIR_CLAUDE_BIN || 'claude';
 try {
   checkLogins(runtimeChoice, { codex, claude }, execFileSync);
 } catch (error) {
   startupMessage = error.message;
   throw error;
 }
 console.log('Planner login and applicable local agent login checks passed. Runtime: '+runtimeChoice);
 // Mimir serves its own web app only when given a built one; without it :7700 is API-only.
 const mimirWeb=join(ecosystem,'mimir/apps/web/dist');
 const webRoot=process.env.MIMIR_WEB_ROOT || (existsSync(join(mimirWeb,'index.html'))?mimirWeb:undefined);
 startupMessage = 'Mimir could not start. Check the core log for the controller error.';
 mimir = await startMimir({...process.env,...(webRoot?{MIMIR_WEB_ROOT:webRoot}:{}),MIMIR_CODEX_BIN:codex,MIMIR_CLAUDE_BIN:claude,MIMIR_HOST:'127.0.0.1',MIMIR_PORT:process.env.MIMIR_PORT || '7700',MIMIR_RUNTIME:runtimeChoice,MIMIR_FLEET_CONFIG:fleetConfig,MIMIR_DATA_DIR:join(root,'mimir'),MIMIR_WORKTREE_ROOT:join(root,'worktrees'),MIMIR_LOG_LEVEL:'warn'});
 const mtoken=mimir.auth.token;
 let pairing;
 // Connector credentials (Linear, Jira) stay in the operator's own store: Keychain on macOS, or SINDRI_SECRET_* with SINDRI_SECRET_STORE=env.
 startupMessage = 'Sindri could not start. Check the core log for the planning service error.';
 const operatorSecrets=secretStoreFor(process.env);
 sindri=await startServer({...process.env,SINDRI_HOST:'127.0.0.1',SINDRI_PORT:process.env.SINDRI_PORT || '4310',SINDRI_DATA_DIR:join(root,'sindri')},{webDist:join(ecosystem,'sindri/apps/web/dist'),logLevel:'warn',overrides:{secrets:{get:async name=>name==='local.mimir.token'?mtoken:operatorSecrets.get(name)},approval:{onPairingCode:code=>{pairing=code;}}}});
 const settings=new SettingsStore(sindri.db,()=>new Date());
 const defaults=launcherDefaults(sindri.db,join(root,'sindri'));
 const configured = launcherSettings(settings.get(),{firstRun:defaults.firstRun,mimirPort:process.env.MIMIR_PORT || '7700'});
 settings.put(configured);
 defaults.markApplied();
 console.log('Local Software Factory: '+sindri.url);
 console.log('Planning provider: '+(configured.provider === 'null' ? 'manual' : configured.provider)+'. See Sindri Settings for worker defaults and open the plan to see its assigned agents.');
 if(!process.env.FACTORY_QUIET_AUTH)console.log('Access token (paste into the browser): '+readFileSync(sindri.tokenPath,'utf8').trim());
 if(!process.env.FACTORY_QUIET_AUTH)console.log('Approval pairing code (for approving your plans): '+pairing);
 const workerUrl = process.env.SKIDBLADNIR_URL || (process.env.SKIDBLADNIR_PORT ? `http://127.0.0.1:${process.env.SKIDBLADNIR_PORT}` : undefined);
 startupMessage = 'Heimdall could not start. Check the core log for the dashboard error.';
 heimdall = await startHeimdall({env:{SKIDBLADNIR_URL:workerUrl,HEIMDALL_PORT:process.env.HEIMDALL_PORT || '4320',HEIMDALL_DATA_DIR:join(root,'heimdall'),MIMIR_URL:`http://127.0.0.1:${process.env.MIMIR_PORT || '7700'}`,MIMIR_TOKEN:mtoken,SINDRI_URL:sindri.url,SINDRI_TOKEN:readFileSync(sindri.tokenPath,'utf8').trim()}});
 // A new file renamed into place: writeFileSync's mode would not tighten a file that already exists.
 if (accessFile) {
   startupMessage = 'The factory could not save its access details. Check the data directory permissions in the core log.';
   const temporary = accessFile + '.tmp.' + process.pid;
   try {
     rmSync(temporary, { force: true });
     writeFileSync(temporary, JSON.stringify({ heimdallToken: heimdall.token, operatorCode: heimdall.operatorCode, sindriPairingCode: pairing }), { mode: 0o600, flag: 'wx' });
     const identity = lstatSync(temporary, { bigint: true });
     renameSync(temporary, accessFile);
     publishedAccess = identity;
   } finally {
     rmSync(temporary, { force: true });
   }
 }
 console.log('Heimdall command center: '+heimdall.url);
 if(!process.env.FACTORY_QUIET_AUTH)console.log('Heimdall access token: '+heimdall.token+'\nHeimdall operator code: '+heimdall.operatorCode);
 if(webRoot)console.log('Mimir executor: http://127.0.0.1:'+(process.env.MIMIR_PORT || '7700'));
 if(webRoot&&!process.env.FACTORY_QUIET_AUTH)console.log('Mimir access token: '+mtoken);
 console.log('Keep this terminal open. Press Ctrl+C to stop all three services.');
 if(!process.env.FACTORY_NO_OPEN)spawn('open',[heimdall.url],{stdio:'ignore'});
} catch (error) {
 process.exitCode = 1;
 console.error(error?.message ?? String(error));
 const errorFile = process.env.FACTORY_STARTUP_ERROR_FILE;
 if (errorFile) {
   try { writeFileSync(errorFile, startupMessage, { mode: 0o600 }); }
   catch (reportError) { console.error('Could not report startup failure to the manager: ' + reportError.message); }
 }
 await close?.();
}
