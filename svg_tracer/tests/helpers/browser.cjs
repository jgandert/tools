'use strict';
const { delimiter, dirname } = require('node:path');

// Keep capture and every browser regression on the same selected executable.
// Lazy resolution lets scripts validate their arguments without Playwright.
function launchChromium() {
    const playwright = require.resolve('playwright', {
        paths: [dirname(__dirname), ...(process.env.NODE_PATH || '').split(delimiter).filter(Boolean)],
    });
    const { chromium } = require(playwright);
    const options = { headless: true };
    if (process.env.CHROMIUM_EXECUTABLE_PATH) options.executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;
    return chromium.launch(options);
}

module.exports = { launchChromium };
