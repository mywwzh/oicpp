(function () {
    'use strict';

    // Classic <script> files compiled from TS modules reference the free variable
    // `exports`; define it once before any of them execute.
    if (typeof window.exports === 'undefined') {
        (window as { exports: Record<string, unknown> }).exports = {};
    }

    if (typeof window.require === 'function' && !window.__electronRequireAvailable) {
        return;
    }

    const customRequire = (module: string) => {
        if (module === 'electron') {
            if (window.getElectronModule) {
                return window.getElectronModule();
            }
            throw new Error('Electron module not available');
        }
        throw new Error(`Module '${module}' is not available in renderer process`);
    };
    (window as { require: unknown }).require = customRequire;
    (window.require as { __electronHelper?: boolean }).__electronHelper = true;

    logInfo('Electron Helper: require函数已设置');
})();