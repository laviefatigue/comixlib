(() => {
  'use strict';
  if (window.__COMIX_SHOWCASE__ !== true) return;
  const network = window.fetch.bind(window);
  const cache = new Map();
  const json = (value, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
  function load(name) {
    if (!cache.has(name)) cache.set(name, network('./data/' + name + '.json').then(res => {
      if (!res.ok) throw new Error('Missing ' + name);
      return res.json();
    }).catch(err => { cache.delete(name); throw err; }));
    return cache.get(name);
  }

  let panels, index;
  async function getPanels() {
    if (!panels) {
      const cat = await load('catalog');
      panels = new Map([...(cat.panels || []), ...(cat.ribbon_panels || [])].map(p => [p.key, p]));
    }
    return panels;
  }
  function textOf(value) {
    if (value == null) return '';
    if (typeof value === 'object') return Object.values(value).map(textOf).join(' ');
    return String(value);
  }
  async function search(params) {
    const start = performance.now();
    const query = (params.get('q') || '').trim();
    const tokens = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const limit = Math.max(0, Math.floor(Number(params.get('limit') ?? 12)) || 0);
    if (!index) index = Array.from((await getPanels()).values(), p => {
      const text = textOf([p.spoken_lines?.map(l => typeof l === 'string' ? l : [l.speaker_name, l.verbatim_text, l.text]),
        p.utterances, p.entities, p.tags, p.agnostic_tags, p.scene?.people, p.scene?.objects,
        p.scene?.setting_name, p.scene?.setting_visual, p.scene?.objective_action, p.literal_action,
        p.caption, p.id, p.chapter]).replace(/\s+/g, ' ').trim();
      return { p, text, lower: text.toLowerCase() };
    });
    const hits = [];
    if (tokens.length) for (const { p, text, lower } of index) {
      if (!tokens.every(t => lower.includes(t))) continue;
      const score = tokens.reduce((sum, t) => sum + lower.split(t).length - 1, 0);
      const offset = Math.max(0, lower.indexOf(tokens[0]) - 34);
      hits.push({ key: p.key, id: p.id, chapter: p.chapter, thumb_url: p.thumb_url || p.image_url,
        snippet: text.slice(offset, offset + 150), score });
    }
    hits.sort((a,b) => b.score - a.score);
    return json({ ok: true, query, hits: hits.slice(0, limit), total: hits.length, ms: Math.round(performance.now() - start) });
  }

  const normalize = path => path.replace(/^\/+/, '');
  const canonical = path => normalize(path).replace(/\.md$/i, '').toLowerCase();
  const missing = () => json({ ok: false, error: 'Not in showcase' }, 404);
  window.fetch = async (input, init) => {
    const url = new URL(input.url || input, window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/')) return network(input, init);
    if ((init?.method || input.method || 'GET').toUpperCase() !== 'GET') {
      return json({ ok: false, error: 'Read-only showcase' }, 403);
    }
    const path = url.pathname, params = url.searchParams;
    switch (path) {
      case '/api/manifest': return json(await load('manifest'));
      case '/api/catalog': return json(await load('catalog'));
      case '/api/story-graph-viz': return json(await load('story-graph-viz'));
      case '/api/entities/index': return json(await load('entities-index'));
      case '/api/entities/web': {
        const { by_id } = await load('entities-web');
        const id = params.get('entity')?.trim();
        if (!id) return json({ ok: false, error: 'entity required' }, 400);
        const entry = Object.hasOwn(by_id, id) ? by_id[id] : Object.values(by_id).find(value => {
          const hub = value.web?.hub || value.hub || value;
          return [hub.name, hub.slug, hub.canonical_name].some(name => name && String(name).toLowerCase() === id.toLowerCase());
        });
        if (!entry) return json({ ok: false, not_found: true, entity: id, error: 'No references found for ' + id }, 404);
        return json(entry.web ? entry : { ok: true, web: entry });
      }
      case '/api/wiki/toc': case '/api/wiki/page':
      case '/api/scene-wiki/toc': case '/api/scene-wiki/page': {
        const { toc, pages } = await load(path.includes('scene-wiki') ? 'wiki-scene' : 'wiki-graph');
        if (path.endsWith('/toc')) return json({ ok: true, markdown: toc });
        const key = normalize(params.get('path') || '');
        const match = [key, key + '.md', key.replace(/\.md$/i, '')].find(k => Object.hasOwn(pages, k))
          ?? Object.keys(pages).find(k => canonical(k) === canonical(key));
        if (match == null) return missing();
        return json({ ok: true, markdown: pages[match]?.markdown ?? pages[match] });
      }
      case '/api/panel': {
        const item = (await getPanels()).get(params.get('key'));
        if (!item) return missing();
        const orig_image_url = item.orig_image_url || item.orig_url;
        return json({ ok: true, item: { ...item, orig_image_url, published_cutouts: item.published_cutouts || [], layers: item.layers || [] }, layers: item.layers || [] });
      }
      case '/api/search': return search(params);
      case '/api/library/series': return json({ ok: true, series: [] });
      case '/api/jobs': return json({ ok: true, jobs: [] });
      case '/api/events': return json({ ok: true, events: [] });
      case '/api/design/layers': return json({ ok: true, layers: [] });
      case '/api/ocr/diffs': return json({ ok: true, diffs: [] });
      case '/api/admin/settings': return json({ ok: true, settings: {} });
      default: return missing();
    }
  };
})();
