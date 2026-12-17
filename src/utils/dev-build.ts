// Whether this is a dev build: the vite dev server (`npm run dev`), never a
// release (vite.config.ts defines __EXTENSION_DEV_BUILD__ from vite's command;
// the release runs `vite build`). A build constant, so nothing at run time can
// change it. Dev builds also serve local ur.io development (utils/origins.ts).
export const DEV_BUILD: boolean = __EXTENSION_DEV_BUILD__ === true;
