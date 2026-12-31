/**
 * Native web search via the Obscura headless browser (Rust, low RAM).
 * ATC runs `obscura fetch` against a search results page and parses the
 * raw links, so the agent gets real sources instead of model grounding.
 */
import { execFile } from 'child_process';
import { logger } from '../utils/logger.js';

export function obscuraSearch(query, { timeoutMs = 30000 } = {}) {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
    return new Promise((resolve) => {
        execFile('obscura', ['fetch', url, '--dump', 'links', '--stealth', '--quiet'],
            { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout) => {
                if (err) {
                    logger.warn(`[Search] obscura failed: ${err.message} ${stdout ? String(stdout).slice(0,200) : ''}`);
                    return resolve([]);
                }
                const results = [];
                for (const line of String(stdout).split('\n')) {
                    const m = line.match(/(https?:\/\/\S+)/);
                    if (!m) continue;
                    let href = m[1];
                    try {
                        const u = new URL(href);
                        const uddg = u.searchParams.get('uddg');
                        if (uddg) href = decodeURIComponent(uddg);
                    } catch {}
                    if (href.includes('bing.com') || href.includes('microsoft.com')) continue;
                    const title = line.replace(m[1], '').trim() || href;
                    if (!results.some((r) => r.url === href)) results.push({ title, url: href });
                    if (results.length >= 8) break;
                }
                resolve(results);
            });
    });
}
