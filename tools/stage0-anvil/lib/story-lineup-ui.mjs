/**
 * story-lineup-ui.mjs
 *
 * Serves the self-contained Story Lineup HTML/CSS/JS document.
 */

import fs from 'node:fs';

const HTML_URL = new URL('./story-lineup.html', import.meta.url);
let cachedHtml = null;

export function renderLineupHtml() {
  if (!cachedHtml) {
    cachedHtml = fs.readFileSync(HTML_URL, 'utf8');
  }
  return cachedHtml;
}
