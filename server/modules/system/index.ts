// createAppBrandingService: used by the server entrypoint to serve a per-node PWA manifest and apple title.
export { createAppBrandingService } from './app-branding.service.js';
// createSystemModule: used by the server entrypoint to mount protected system routes.
export { createSystemModule } from './system.module.js';
// readBuiltCommit: used by the server entrypoint to name the running build in `/health`.
export { readBuiltCommit } from './system.service.js';
// keepAwakeService: used by the providers module to hold the computer awake during runs, and by the
// server entrypoint to initialize the saved choice and release the hold on shutdown.
export { keepAwakeService } from './system.module.js';
