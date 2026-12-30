/**
 * ComixLibrary 2.5D Floating Force-Directed Universe Graph Engine
 *
 * Zero-DOM HiDPI Canvas 2D renderer with:
 *   - Organic 2.5D perspective depth (Z-parallax + sinusoidal floating drift)
 *   - Verlet/spring force-directed layout (Coulomb repulsion + Hooke edge attraction + gravity)
 *   - Async off-main-thread WebP avatar decoding via createImageBitmap()
 *   - Weighted curved Bezier links + animated dialogue energy particles
 *   - Hover neighborhood spotlight, drag-to-pull physics, pin/unpin, smooth camera fly-to
 *   - Node & Edge click callbacks for live Dossier inspection
 */
(function (global) {
  'use strict';

  const TYPE_STYLE = {
    character: { color: '#38bdf8', glow: 'rgba(56, 189, 248, 0.48)', ring: '#7dd3fc', label: 'Character' },
    object: { color: '#f59e0b', glow: 'rgba(245, 158, 11, 0.45)', ring: '#fcd34d', label: 'Object / Prop' },
    location: { color: '#a78bfa', glow: 'rgba(167, 139, 250, 0.45)', ring: '#c4b5fd', label: 'Location' },
    cutout: { color: '#34d399', glow: 'rgba(52, 211, 153, 0.50)', ring: '#6ee7b7', label: 'VP8L Cutout' },
  };

  class UniverseGraphEngine {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false });
      this.onSelectNode = opts.onSelectNode || (() => {});
      this.onSelectEdge = opts.onSelectEdge || (() => {});
      this.onOpenRefWeb = opts.onOpenRefWeb || (() => {});
      this.onStats = opts.onStats || (() => {});
      this.onZoomChange = opts.onZoomChange || (() => {});
      this.lastZoomPercent = null;
      this.urlTransform = opts.urlTransform || ((u) => u);
      this.safeInsets = opts.safeInsets || null;
      this.rightInset = typeof opts.rightInset === 'number' ? opts.rightInset : null;

      this.rawData = null;
      this.nodes = [];
      this.edges = [];
      this.nodeById = new Map();
      this.adj = new Map();
      this.bitmaps = new Map(); // url -> ImageBitmap | 'loading' | 'failed'

      this.filters = {
        scope: 'core',
        types: new Set(['character', 'object', 'location', 'cutout']),
        chapter: '',
        minWeight: 1,
        query: '',
      };

      // Camera state (world coords -> screen)
      this.cam = { x: 0, y: 0, zoom: 0.92, targetX: 0, targetY: 0, targetZoom: 0.92, flying: false };
      this.physicsEnabled = true;
      this.floatEnabled = true;
      this.alpha = 1.0;

      // Interaction state
      this.hoverNode = null;
      this.hoverEdge = null;
      this.selectedNodeId = null;
      this.selectedEdgeId = null;
      this.dragNode = null;
      this.panning = false;
      this.dragMoved = false;
      this.ptrDown = { x: 0, y: 0, camX: 0, camY: 0 };
      this.lastClickTime = 0;
      this.lastClickNodeId = null;

      // Animation loop
      this.rafId = null;
      this.running = false;
      this.time = 0;
      this.fpsFrames = 0;
      this.fpsLast = performance.now();
      this.fps = 60;

      // Pre-seeded ambient starfield for 3D depth parallax
      this.stars = Array.from({ length: 85 }, (_, i) => ({
        x: ((Math.sin(i * 12.9898) * 43758.5453) % 1) * 2400 - 1200,
        y: ((Math.sin(i * 78.233) * 43758.5453) % 1) * 1800 - 900,
        z: 0.15 + ((i * 37) % 100) / 160,
        r: 0.7 + ((i * 19) % 10) / 10,
      }));

      this._bindEvents();
      this._resizeObserver = typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => this.resize())
        : null;
      if (this._resizeObserver && canvas.parentElement) {
        this._resizeObserver.observe(canvas.parentElement);
      }
      this.resize();
      this._emitZoomChange();
    }

    resize() {
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      this.width = Math.max(300, Math.floor(rect.width));
      this.height = Math.max(260, Math.floor(rect.height));
      this.dpr = dpr;
      this.canvas.width = Math.floor(this.width * dpr);
      this.canvas.height = Math.floor(this.height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    setData(graphData) {
      this.rawData = graphData;
      this.selectedNodeId = this.selectedEdgeId = null;
      this.filters.query = '';
      this._rebuildVisibleGraph(true);
    }

    setFilters(partial) {
      const previousScope = this.filters.scope;
      if (partial.scope) this.filters.scope = partial.scope === 'all' ? 'all' : 'core';
      if (partial.types) this.filters.types = new Set(partial.types);
      if (partial.chapter !== undefined) this.filters.chapter = String(partial.chapter || '');
      if (partial.minWeight !== undefined) this.filters.minWeight = Math.max(1, Number(partial.minWeight) || 1);
      if (partial.query !== undefined) this.filters.query = String(partial.query || '').trim().toLowerCase();
      this._rebuildVisibleGraph(false, previousScope !== this.filters.scope);
    }

    _rebuildVisibleGraph(resetPositions, scopeChanged = false) {
      if (!this.rawData) return;
      const prevPos = new Map();
      if (!resetPositions) {
        for (const n of this.nodes) {
          prevPos.set(n.id, { x: n.x, y: n.y, z: n.z, vx: n.vx, vy: n.vy, pinned: n.pinned });
        }
      }

      const fTypes = this.filters.types;
      const fCh = this.filters.chapter;
      const minW = this.filters.minWeight;

      let rawNodes = (this.rawData.nodes || []).filter((n) => {
        if (!fTypes.has(n.type)) return false;
        if (fCh && !(n.chapters || []).includes(fCh)) return false;
        return true;
      });

      const visibleIds = new Set(rawNodes.map((n) => n.id));
      let rawEdges = (this.rawData.edges || []).filter((e) => {
        if (!visibleIds.has(e.source) || !visibleIds.has(e.target)) return false;
        if (e.weight < minW) return false;
        if (fCh && !(e.chapters || []).includes(fCh)) return false;
        return true;
      });

      // Degree calculation for radius & initial radial placement
      const degMap = new Map();
      for (const e of rawEdges) {
        degMap.set(e.source, (degMap.get(e.source) || 0) + e.weight);
        degMap.set(e.target, (degMap.get(e.target) || 0) + e.weight);
      }

      this.hoverNode = this.hoverEdge = null;
      const ranked = [...rawNodes].sort((a,b) => (degMap.get(b.id) || 0) - (degMap.get(a.id) || 0) || b.count - a.count);
      const q = this.filters.query;
      const matches = q ? ranked.filter(n => n.label.toLowerCase().includes(q)) : [];
      if (q) this.selectedNodeId = matches[0]?.id || null;
      if (!visibleIds.has(this.selectedNodeId)) this.selectedNodeId = null;
      if (this.filters.scope === 'core') {
        const connected = ranked.filter(n => degMap.has(n.id));
        const keep = new Set((connected.length ? connected : ranked).slice(0, 28).map(n => n.id));
        const focus = this.selectedNodeId;
        if (focus && (q || !keep.has(focus))) {
          const strongest = rawEdges.filter(e => e.source === focus || e.target === focus)
            .sort((a, b) => b.weight - a.weight).slice(0, 8);
          keep.add(focus);
          for (const e of strongest) keep.add(e.source === focus ? e.target : e.source);
        }
        for (const n of matches) keep.add(n.id);
        rawNodes = ranked.filter(n => keep.has(n.id));
        rawEdges = rawEdges.filter(e => keep.has(e.source) && keep.has(e.target));
      }

      const maxCount = Math.max(1, ...rawNodes.map((n) => n.count || 1));
      const typeAngleBase = { character: 0, object: Math.PI * 0.68, location: Math.PI * 1.35, cutout: Math.PI * 0.35 };

      this.nodes = rawNodes.map((rn, idx) => {
        const prev = prevPos.get(rn.id);
        const norm = Math.sqrt((rn.count || 1) / maxCount);
        const radius = Math.round(16 + norm * 24);
        const seed = [...String(rn.id)].reduce((h,c) => Math.imul(h^c.charCodeAt(0),16777619)>>>0,2166136261);
        const angle = (typeAngleBase[rn.type] || 0) + (seed % 6283)/1000;
        const spread = 135 + Math.sqrt(idx+1)*105;
        const aspect = Math.sqrt(Math.max(.55,Math.min(2.1,(this.width||1000)/(this.height||700))));

        const node = {
          ...rn,
          radius,
          degree: degMap.get(rn.id) || 0,
          x: prev ? prev.x : Math.cos(angle) * spread * aspect,
          y: prev ? prev.y : Math.sin(angle) * spread / aspect,
          z: prev ? prev.z : ((((idx * 73) % 100) / 100) * 0.85 - 0.42),
          vx: prev ? prev.vx : 0,
          vy: prev ? prev.vy : 0,
          phase: (idx * 1.618) % (Math.PI * 2),
          pinned: prev ? prev.pinned : false,
        };
        if (node.avatar_url) this._preloadAvatar(node.avatar_url);
        return node;
      });

      this.nodeById = new Map(this.nodes.map((n) => [n.id, n]));
      this.adj = new Map();
      for (const n of this.nodes) this.adj.set(n.id, new Map());

      this.edges = rawEdges.map((re, idx) => {
        const s = this.nodeById.get(re.source);
        const t = this.nodeById.get(re.target);
        if (s && t) {
          this.adj.get(s.id).set(t.id, re);
          this.adj.get(t.id).set(s.id, re);
        }
        return {
          ...re,
          sNode: s,
          tNode: t,
          pulseOffset: (idx * 0.27) % 1,
        };
      });

      this.alpha = Math.max(this.alpha, 0.85);
      const warm = resetPositions || scopeChanged;
      if (warm) {
        const running = this.physicsEnabled;
        this.physicsEnabled = true;
        for (let tick = 0; tick < 160; tick++) this._stepPhysics();
        this.physicsEnabled = running;
      }
      this.fitView(warm);
      this.onStats({ nodes: this.nodes.length, edges: this.edges.length, fps: this.fps });

      const selected = this.nodeById.get(this.selectedNodeId);
      if (selected) this._select(selected, !!q);
    }

    _preloadAvatar(rawUrl) {
      const url = this.urlTransform(rawUrl);
      if (!url || this.bitmaps.has(url)) return;
      this.bitmaps.set(url, 'loading');
      fetch(url)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('img err'))))
        .then((blob) => (typeof createImageBitmap === 'function' ? createImageBitmap(blob) : Promise.reject(new Error('no bitmap'))))
        .then((bmp) => {
          this.bitmaps.set(url, bmp);
        })
        .catch(() => {
          this.bitmaps.set(url, 'failed');
        });
    }

    start() {
      if (this.running) return;
      this.running = true;
      this.resize();
      const tick = (now) => {
        if (!this.running) return;
        this.time = now * 0.001;
        this._stepPhysics();
        this._stepCamera();
        this._draw();

        this.fpsFrames++;
        if (now - this.fpsLast >= 650) {
          this.fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsLast));
          this.fpsFrames = 0;
          this.fpsLast = now;
          this.onStats({ nodes: this.nodes.length, edges: this.edges.length, fps: this.fps });
        }
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    stop() {
      this.running = false;
      if (this.rafId != null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    }

    _getSafeInsets(override = null) {
      const h = Math.max(260, this.height || 600);
      const w = Math.max(300, this.width || 900);
      let top = Math.min(110, Math.max(88, h * 0.12));
      let bottom = 68;
      let left = 72;
      let right = typeof this.rightInset === 'number' ? this.rightInset : 72;

      const parent = this.canvas?.parentElement;
      if (parent && typeof parent.getBoundingClientRect === 'function') {
        const pRect = parent.getBoundingClientRect();
        if (pRect && pRect.width > 0 && pRect.height > 0 && typeof parent.querySelector === 'function') {
          for (const sel of ['.ug-hud-top', '.ug-result-count']) {
            const el = parent.querySelector(sel);
            if (!el || el.hidden || typeof el.getBoundingClientRect !== 'function') continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              const hudBottom = r.bottom - pRect.top;
              if (hudBottom > 0) top = Math.max(top, Math.min(h * 0.32, Math.ceil(hudBottom + 14)));
            }
          }
          for (const sel of ['.ug-hud-bottom', '.ug-view-menu']) {
            const el = parent.querySelector(sel);
            if (!el || el.hidden || typeof el.getBoundingClientRect !== 'function') continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              const hudFromBottom = pRect.bottom - r.top;
              if (hudFromBottom > 0) bottom = Math.max(bottom, Math.min(h * 0.24, Math.ceil(hudFromBottom + 14)));
            }
          }
          const shell = parent.parentElement;
          const dossier = shell && typeof shell.querySelector === 'function' ? shell.querySelector('#ugDossier') : null;
          if (dossier && !dossier.hidden && typeof dossier.getBoundingClientRect === 'function') {
            const dRect = dossier.getBoundingClientRect();
            if (dRect.width > 0 && dRect.height > 0 && dRect.left < pRect.right - 2 && dRect.right > pRect.left + 2) {
              const overlap = pRect.right - dRect.left;
              if (overlap > 0) right = Math.max(right, Math.min(w * 0.45, Math.ceil(overlap + 16)));
            }
          }
        }
      }

      const custom = { ...(this.safeInsets || {}), ...(override || {}) };
      if (typeof custom.top === 'number') top = custom.top;
      if (typeof custom.bottom === 'number') bottom = custom.bottom;
      if (typeof custom.left === 'number') left = custom.left;
      if (typeof custom.right === 'number') right = custom.right;

      if (left + right > w - 80) {
        const scale = Math.max(0, (w - 80) / Math.max(1, left + right));
        left *= scale;
        right *= scale;
      }
      if (top + bottom > h - 80) {
        const scale = Math.max(0, (h - 80) / Math.max(1, top + bottom));
        top *= scale;
        bottom *= scale;
      }
      return { top, bottom, left, right };
    }

    _projectWithCam(wx, wy, z, camX, camY, zoom) {
      const persp = 1 / (1 - z * 0.28);
      const scale = zoom * persp;
      return {
        x: (wx - camX) * scale + this.width / 2,
        y: (wy - camY) * scale + this.height / 2,
        scale,
      };
    }

    project(wx, wy, z = 0) {
      return this.worldToScreen(wx, wy, z);
    }

    fitView(instant = false, opts = null) {
      if (!this.nodes.length) return;
      const insets = this._getSafeInsets(opts?.safeInsets || null);
      const safeLeft = insets.left;
      const safeRight = this.width - insets.right;
      const safeTop = insets.top;
      const safeBottom = this.height - insets.bottom;
      const safeW = Math.max(80, safeRight - safeLeft);
      const safeH = Math.max(80, safeBottom - safeTop);
      const safeCx = (safeLeft + safeRight) / 2;
      const safeCy = (safeTop + safeBottom) / 2;
      const dxScreen = safeCx - this.width / 2;
      const dyScreen = safeCy - this.height / 2;

      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const n of this.nodes) {
        if (n.x - (n.radius + 18) < minX) minX = n.x - (n.radius + 18);
        if (n.x + (n.radius + 18) > maxX) maxX = n.x + (n.radius + 18);
        if (n.y - (n.radius + 20) < minY) minY = n.y - (n.radius + 20);
        if (n.y + (n.radius + 36) > maxY) maxY = n.y + (n.radius + 36);
      }
      const spanX = Math.max(160, maxX - minX);
      const spanY = Math.max(140, maxY - minY);
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;

      let z = Math.max(0.15, Math.min(3.0, Math.min(safeW / (spanX * 1.16), safeH / (spanY * 1.16))));
      let targetX = cx - dxScreen / z;
      let targetY = cy - dyScreen / z;

      const measureProjected = (camX, camY, zoom) => {
        let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
        for (const n of this.nodes) {
          const zBase = n._zLive != null ? n._zLive : (n.z || 0);
          const zWorst = Math.min(0.65, Math.max(zBase, (n.z || 0) + (this.floatEnabled ? 0.08 : 0)));
          const floatPad = this.floatEnabled ? 4 : 0;
          const zList = zWorst === zBase ? [zBase] : [zBase, zWorst];
          for (let zi = 0; zi < zList.length; zi++) {
            const p = this._projectWithCam(n.x, n.y, zList[zi], camX, camY, zoom);
            const r = Math.max(7, n.radius * p.scale);
            const padX = r + Math.max(6, 12 * p.scale);
            const padTop = r + floatPad * p.scale + Math.max(6, 10 * p.scale);
            const padBot = r + floatPad * p.scale + 22;
            if (p.x - padX < pMinX) pMinX = p.x - padX;
            if (p.x + padX > pMaxX) pMaxX = p.x + padX;
            if (p.y - padTop < pMinY) pMinY = p.y - padTop;
            if (p.y + padBot > pMaxY) pMaxY = p.y + padBot;
          }
        }
        return { pMinX, pMaxX, pMinY, pMaxY };
      };

      for (let iter = 0; iter < 4; iter++) {
        const b = measureProjected(targetX, targetY, z);
        const pW = Math.max(1, b.pMaxX - b.pMinX);
        const pH = Math.max(1, b.pMaxY - b.pMinY);
        if (pW > safeW || pH > safeH) {
          const shrink = Math.min(safeW / pW, safeH / pH) * 0.985;
          z = Math.max(0.15, Math.min(3.0, z * shrink));
        }
        const b2 = measureProjected(targetX, targetY, z);
        const errX = ((b2.pMinX + b2.pMaxX) / 2) - safeCx;
        const errY = ((b2.pMinY + b2.pMaxY) / 2) - safeCy;
        targetX += errX / z;
        targetY += errY / z;
        const b3 = measureProjected(targetX, targetY, z);
        if (b3.pMinX >= safeLeft && b3.pMaxX <= safeRight && b3.pMinY >= safeTop && b3.pMaxY <= safeBottom) {
          break;
        }
      }

      this.cam.targetX = targetX;
      this.cam.targetY = targetY;
      this.cam.targetZoom = z;
      if (instant) {
        this.cam.x = targetX;
        this.cam.y = targetY;
        this.cam.zoom = z;
        this.cam.flying = false;
        this._emitZoomChange();
      } else {
        this.cam.flying = true;
      }
    }

    setPhysics(enabled) { this.physicsEnabled = !!enabled; return this.physicsEnabled; }
    togglePhysics() { return this.setPhysics(!this.physicsEnabled); }

    clearFocus() {
      this.selectedNodeId = this.selectedEdgeId = null;
      this.setFilters({ query: '' });
    }

    focusNode(nodeId, fly = true) {
      this.selectedNodeId = nodeId;
      this.filters.query = '';
      this._rebuildVisibleGraph(false);
      const target = this.nodeById.get(nodeId);
      if (target && fly) this._flyTo(target);
    }

    _select(n, fly) {
      this.selectedNodeId = n.id;
      this.selectedEdgeId = null;
      if (fly) this._flyTo(n);
      this._emitNodeSelection(n);
    }

    _flyTo(n) {
      this.cam.targetX = n.x;
      this.cam.targetY = n.y;
      this.cam.targetZoom = Math.max(0.25,Math.min(3,this.cam.zoom<0.9?1.2:this.cam.zoom));
      this.cam.flying = true;
    }

    reheat() {
      this.alpha = 1.0;
    }

    _emitZoomChange() {
      const percent = Math.round(this.cam.zoom * 100);
      if (percent === this.lastZoomPercent) return;
      this.lastZoomPercent = percent;
      this.onZoomChange(this.cam.zoom);
    }

    _stepCamera() {
      if (!this.cam.flying) return;
      const lerp = 0.14;
      this.cam.x += (this.cam.targetX - this.cam.x) * lerp;
      this.cam.y += (this.cam.targetY - this.cam.y) * lerp;
      this.cam.zoom += (this.cam.targetZoom - this.cam.zoom) * lerp;
      this._emitZoomChange();
      if (
        Math.abs(this.cam.targetX - this.cam.x) < 0.6 &&
        Math.abs(this.cam.targetY - this.cam.y) < 0.6 &&
        Math.abs(this.cam.targetZoom - this.cam.zoom) < 0.004
      ) {
        this.cam.x = this.cam.targetX;
        this.cam.y = this.cam.targetY;
        this.cam.zoom = this.cam.targetZoom;
        this.cam.flying = false;
        this._emitZoomChange();
      }
    }

    _stepPhysics() {
      const nodes = this.nodes;
      const edges = this.edges;
      if (!nodes.length) return;

      if (this.physicsEnabled && (this.alpha > 0.015 || this.dragNode)) {
        const a = this.dragNode ? Math.max(this.alpha, 0.28) : this.alpha;
        const nLen = nodes.length;

        // 1. Pairwise soft-core Coulomb repulsion + collision separation
        for (let i = 0; i < nLen; i++) {
          const u = nodes[i];
          for (let j = i + 1; j < nLen; j++) {
            const v = nodes[j];
            let dx = v.x - u.x;
            let dy = v.y - u.y;
            let d2 = dx * dx + dy * dy + 0.1;
            if (d2 > 680 * 680) continue;
            const d = Math.sqrt(d2);
            const minSep = u.radius + v.radius + 12 + (this.filters.scope === 'core' ? 84 : 36);
            let f = ((this.filters.scope === 'core' ? 15500 : 7400) / d2) * a;
            if (d < minSep) f += (minSep - d) * 0.18;
            const fx = (dx / d) * f;
            const fy = (dy / d) * f;
            if (!u.pinned && u !== this.dragNode) { u.vx -= fx; u.vy -= fy; }
            if (!v.pinned && v !== this.dragNode) { v.vx += fx; v.vy += fy; }
          }
        }

        // 2. Hooke spring edges (stronger links pull connected characters closer)
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i];
          const u = e.sNode;
          const v = e.tNode;
          if (!u || !v) continue;
          const dx = v.x - u.x;
          const dy = v.y - u.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const rest = (this.filters.scope === 'core' ? 60 : 0) + Math.max(122, 275 - Math.min(130, Math.log2(e.weight + 1) * 30));
          const k = (0.012 + Math.min(0.032, e.weight * 0.0022)) * a;
          const f = (d - rest) * k;
          const fx = (dx / d) * f;
          const fy = (dy / d) * f;
          if (!u.pinned && u !== this.dragNode) { u.vx += fx; u.vy += fy; }
          if (!v.pinned && v !== this.dragNode) { v.vx -= fx; v.vy -= fy; }
        }

        // 3. Soft center gravity & velocity integration
        for (let i = 0; i < nLen; i++) {
          const n = nodes[i];
          if (n.pinned || n === this.dragNode) {
            n.vx = 0;
            n.vy = 0;
            continue;
          }
          const grav = n.type === 'character' ? 0.009 : 0.005;
          n.vx -= n.x * grav * a;
          n.vy -= n.y * grav * a;
          n.vx *= 0.84;
          n.vy *= 0.84;
          // Clamp velocity for buttery motion
          const spd = Math.hypot(n.vx, n.vy);
          if (spd > 28) {
            n.vx = (n.vx / spd) * 28;
            n.vy = (n.vy / spd) * 28;
          }
          n.x += n.vx;
          n.y += n.vy;
        }

        this.alpha *= 0.986;
      }

      // 4. Subtle ambient 2.5D floating Z-depth oscillation
      if (this.floatEnabled) {
        const t = this.time;
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          n._floatY = Math.sin(t * 0.95 + n.phase) * 3.8;
          n._zLive = n.z + Math.cos(t * 0.6 + n.phase * 1.3) * 0.08;
        }
      } else {
        for (let i = 0; i < nodes.length; i++) {
          nodes[i]._floatY = 0;
          nodes[i]._zLive = nodes[i].z;
        }
      }
    }

    worldToScreen(wx, wy, z = 0) {
      const persp = 1 / (1 - z * 0.28);
      const sx = (wx - this.cam.x) * this.cam.zoom * persp + this.width / 2;
      const sy = (wy - this.cam.y) * this.cam.zoom * persp + this.height / 2;
      return { x: sx, y: sy, scale: this.cam.zoom * persp };
    }

    screenToWorld(sx, sy) {
      return {
        x: (sx - this.width / 2) / this.cam.zoom + this.cam.x,
        y: (sy - this.height / 2) / this.cam.zoom + this.cam.y,
      };
    }

    _hitTestNode(sx, sy) {
      // Test front-most (highest Z) first
      let best = null;
      let bestZ = -999;
      for (let i = 0; i < this.nodes.length; i++) {
        const n = this.nodes[i];
        const p = this.worldToScreen(n.x, n.y + (n._floatY || 0), n._zLive || 0);
        const r = Math.max(10, n.radius * p.scale + 4);
        const dx = sx - p.x;
        const dy = sy - p.y;
        if (dx * dx + dy * dy <= r * r && (n._zLive || 0) >= bestZ) {
          best = n;
          bestZ = n._zLive || 0;
        }
      }
      return best;
    }

    _hitTestEdge(sx, sy) {
      let best = null;
      let bestDist = 10;
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        if (!e.sNode || !e.tNode) continue;
        const a = this.worldToScreen(e.sNode.x, e.sNode.y + (e.sNode._floatY || 0), e.sNode._zLive || 0);
        const b = this.worldToScreen(e.tNode.x, e.tNode.y + (e.tNode._floatY || 0), e.tNode._zLive || 0);
        // Distance to quadratic midpoint curve approximation (check 6 segments)
        const mx = (a.x + b.x) / 2 - (b.y - a.y) * 0.08;
        const my = (a.y + b.y) / 2 + (b.x - a.x) * 0.08;
        let px = a.x, py = a.y;
        for (let s = 1; s <= 6; s++) {
          const t = s / 6;
          const u = 1 - t;
          const qx = u * u * a.x + 2 * u * t * mx + t * t * b.x;
          const qy = u * u * a.y + 2 * u * t * my + t * t * b.y;
          const dist = this._distToSeg(sx, sy, px, py, qx, qy);
          if (dist < bestDist) {
            bestDist = dist;
            best = e;
          }
          px = qx;
          py = qy;
        }
      }
      return best;
    }

    _distToSeg(px, py, x1, y1, x2, y2) {
      const dx = x2 - x1, dy = y2 - y1;
      const len2 = dx * dx + dy * dy;
      if (len2 < 0.01) return Math.hypot(px - x1, py - y1);
      const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
      return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    }

    _draw() {
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;

      // 1. Deep space radial gradient backdrop
      const bg = ctx.createRadialGradient(w * 0.48, h * 0.44, 40, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
      bg.addColorStop(0, '#0f172a');
      bg.addColorStop(0.58, '#070b14');
      bg.addColorStop(1, '#03060c');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // 2. Subtle parallax depth starfield
      ctx.fillStyle = 'rgba(148, 163, 184, 0.24)';
      for (let i = 0; i < this.stars.length; i++) {
        const st = this.stars[i];
        const sx = ((st.x - this.cam.x * st.z * 0.35) % w + w) % w;
        const sy = ((st.y - this.cam.y * st.z * 0.35) % h + h) % h;
        ctx.beginPath();
        ctx.arc(sx, sy, st.r, 0, Math.PI * 2);
        ctx.fill();
      }

      const activeId = this.hoverNode?.id || this.selectedNodeId || null;
      const activeAdj = activeId ? this.adj.get(activeId) : null;
      const query = this.filters.query;

      // Project all nodes once
      const proj = new Map();
      for (let i = 0; i < this.nodes.length; i++) {
        const n = this.nodes[i];
        proj.set(n.id, this.worldToScreen(n.x, n.y + (n._floatY || 0), n._zLive || 0));
      }

      // 3. Draw curved edges + animated flow particles
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const pa = proj.get(e.source);
        const pb = proj.get(e.target);
        if (!pa || !pb) continue;

        const isSelEdge = this.selectedEdgeId === e.id || this.hoverEdge === e;
        const isConnectedToActive = activeId && (e.source === activeId || e.target === activeId);
        const dimmed = (activeId && !isConnectedToActive && !isSelEdge) || (this.hoverEdge && this.hoverEdge !== e);

        const mx = (pa.x + pb.x) / 2 - (pb.y - pa.y) * 0.08;
        const my = (pa.y + pb.y) / 2 + (pb.x - pa.x) * 0.08;

        const isDlg = e.dialogue_weight > 0;
        const baseAlpha = dimmed ? 0.06 : isSelEdge ? 0.92 : isConnectedToActive ? 0.72 : Math.min(0.42, 0.14 + Math.log2(e.weight + 1) * 0.08);
        const lw = Math.min(5.5, (isSelEdge ? 2.8 : 0.9) + Math.log2(e.weight + 1) * 0.75) * Math.min(1.4, this.cam.zoom + 0.3);

        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.quadraticCurveTo(mx, my, pb.x, pb.y);
        ctx.strokeStyle = isSelEdge
          ? '#7dd3fc'
          : isDlg
          ? `rgba(56, 189, 248, ${baseAlpha.toFixed(3)})`
          : `rgba(148, 163, 184, ${baseAlpha.toFixed(3)})`;
        ctx.lineWidth = lw;
        ctx.stroke();

        // Animated flow spark along strong or highlighted edges
        if (!dimmed && (isConnectedToActive || isSelEdge || e.weight >= 4)) {
          const t = (this.time * (isDlg ? 0.42 : 0.24) + e.pulseOffset) % 1;
          const u = 1 - t;
          const qx = u * u * pa.x + 2 * u * t * mx + t * t * pb.x;
          const qy = u * u * pa.y + 2 * u * t * my + t * t * pb.y;
          ctx.beginPath();
          ctx.arc(qx, qy, isSelEdge ? 3.4 : 2.2, 0, Math.PI * 2);
          ctx.fillStyle = isDlg ? '#7dd3fc' : '#fde68a';
          ctx.fill();
        }

        // Edge weight badge when hovered/connected
        if (isSelEdge) {
          const lx = 0.25 * pa.x + 0.5 * mx + 0.25 * pb.x;
          const ly = 0.25 * pa.y + 0.5 * my + 0.25 * pb.y;
          const lbl = e.kind === 'cutout' ? 'Published cutout' : `${e.shared_count || e.weight} shared panels`;
          ctx.font = '600 10px Inter, system-ui, sans-serif';
          const tw = ctx.measureText(lbl).width + 10;
          ctx.fillStyle = 'rgba(7, 11, 20, 0.88)';
          ctx.beginPath();
          ctx.roundRect(lx - tw / 2, ly - 9, tw, 18, 9);
          ctx.fill();
          ctx.strokeStyle = isSelEdge ? '#38bdf8' : 'rgba(56, 189, 248, 0.45)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#e0f2fe';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(lbl, lx, ly);
        }
      }

      // 4. Depth-sort nodes (back to front by live Z) for true 2.5D layering
      const sorted = [...this.nodes].sort((a, b) => (a._zLive || 0) - (b._zLive || 0));
      const labels = [];
      for (let i = 0; i < sorted.length; i++) {
        const n = sorted[i];
        const p = proj.get(n.id);
        if (!p) continue;
        const r = Math.max(7, n.radius * p.scale);
        if (p.x + r + 80 < 0 || p.x - r - 80 > w || p.y + r + 50 < 0 || p.y - r - 50 > h) continue;

        const st = TYPE_STYLE[n.type] || TYPE_STYLE.character;
        const isHot = this.hoverNode === n || this.selectedNodeId === n.id;
        const isNeighbor = activeAdj ? activeAdj.has(n.id) : false;
        const isEdgeEnd = this.hoverEdge && (this.hoverEdge.source === n.id || this.hoverEdge.target === n.id);
        const isQueryMatch = query && n.label.toLowerCase().includes(query);
        const dimmed =
          (activeId && !isHot && !isNeighbor) ||
          (this.hoverEdge && !isEdgeEnd) ||
          (query && !isQueryMatch && !isHot);

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.46 : Math.max(0.74, Math.min(1, 0.88 + (n._zLive || 0) * 0.3));

        // Ambient 3D floating glow halo
        if (isHot || isQueryMatch || n.count >= 12) {
          const glowR = r * (isHot ? 1.85 : 1.45);
          const g = ctx.createRadialGradient(p.x, p.y, r * 0.6, p.x, p.y, glowR);
          g.addColorStop(0, st.glow);
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, glowR, 0, Math.PI * 2);
          ctx.fill();
        }

        // Floating shadow offset for 3D depth feel
        ctx.beginPath();
        ctx.arc(p.x, p.y + Math.max(2, r * 0.16), r * 0.96, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
        ctx.fill();

        // Circular avatar portrait (decoded ImageBitmap) or crisp orb fallback
        const bmpUrl = n.avatar_url ? this.urlTransform(n.avatar_url) : '';
        const bmp = bmpUrl ? this.bitmaps.get(bmpUrl) : null;
        ctx.save();
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.clip();
        if (bmp && typeof bmp === 'object' && bmp.width > 0) {
          const bw = bmp.width;
          const bh = bmp.height;
          // Center-top square crop (ideal for character portraits in vertical panels!)
          const side = Math.min(bw, bh);
          const sx = (bw - side) / 2;
          const sy = Math.min(bh - side, bh * 0.08);
          ctx.drawImage(bmp, sx, sy, side, side, p.x - r, p.y - r, r * 2, r * 2);
        } else {
          const orbG = ctx.createRadialGradient(p.x - r * 0.3, p.y - r * 0.3, r * 0.1, p.x, p.y, r);
          orbG.addColorStop(0, st.ring);
          orbG.addColorStop(1, '#0f172a');
          ctx.fillStyle = orbG;
          ctx.fillRect(p.x - r, p.y - r, r * 2, r * 2);
          ctx.fillStyle='#f8fafc';ctx.textAlign='center';ctx.textBaseline='middle';ctx.font='700 '+Math.round(Math.max(10,r*.62))+'px Inter,system-ui';
          ctx.fillText((st.label[0]||'?')+'·'+(n.label?.[0]||'?').toUpperCase(),p.x,p.y,Math.max(8,r*1.6));
        }
        ctx.restore();

        // Crisp glowing ring border
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.strokeStyle = isHot ? '#ffffff' : n.pinned ? '#fbbf24' : st.color;
        ctx.lineWidth = isHot ? 3 : n.pinned ? 2.4 : 1.8;
        ctx.stroke();

        // Count pill on top-right of significant nodes
        if (r >= 15 && n.count > 1) {
          const badge = String(n.count);
          ctx.font = '700 9px Inter, system-ui, sans-serif';
          const bw = Math.max(16, ctx.measureText(badge).width + 8);
          const bx = p.x + r * 0.68;
          const by = p.y - r * 0.68;
          ctx.fillStyle = '#090f1d';
          ctx.beginPath();
          ctx.roundRect(bx - bw / 2, by - 7.5, bw, 15, 7.5);
          ctx.fill();
          ctx.strokeStyle = st.color;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.fillStyle = '#f8fafc';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(badge, bx, by);
        }

        labels.push({ n, p, r, st, isHot, isNeighbor, isQueryMatch, dimmed });
        ctx.restore();
      }

      // Reserve focused and prominent labels before peripheral labels, over all avatars.
      const priority = l => l.isHot ? 4 : l.isQueryMatch ? 3 : l.isNeighbor ? 2 : l.dimmed ? 0 : 1;
      labels.sort((a,b) => priority(b) - priority(a) || b.n.degree - a.n.degree);
      const occupied = labels.map(({p,r}) => ({ x:p.x, y:p.y, half:r, height:r }));
      for (const { n, p, r, st, isHot, isNeighbor, isQueryMatch, dimmed } of labels) {
        ctx.save();
        ctx.globalAlpha = dimmed && !isHot ? 0.56 : 1;
        if (isHot || isQueryMatch || (isNeighbor && n.degree>=2) || (!activeId && n.degree>=8 && this.cam.zoom>=0.75)) {
          const fontSize = Math.round(Math.max(10, Math.min(13, 11 * Math.sqrt(p.scale))));
          ctx.font = `${isHot ? '700' : '600'} ${fontSize}px Inter, system-ui, sans-serif`;
          const lbl = !isHot && n.label.length > 26 ? n.label.slice(0, 24) + '…' : n.label;
          const tw = ctx.measureText(lbl).width + 12;
          const x = Math.max(tw/2, Math.min(w - tw/2, p.x));
          const fits = y => y > 10 && y < h - 10 && !occupied.some(b =>
            Math.abs(x-b.x) < tw/2+b.half+2 && Math.abs(y-b.y) < b.height+10);
          let ly = [p.y+r+13, p.y-r-13].find(fits);
          if (ly == null && !isHot) { ctx.restore(); continue; }
          ly ??= p.y+r+23 < h ? p.y+r+13 : p.y-r-13;
          occupied.push({ x, y:ly, half:tw/2, height:10 });
          ctx.fillStyle = isHot ? 'rgba(14, 24, 44, 0.94)' : 'rgba(6, 10, 19, 0.78)';
          ctx.beginPath();
          ctx.roundRect(x - tw / 2, ly - 9, tw, 18, 6);
          ctx.fill();
          if (isHot) {
            ctx.strokeStyle = st.color;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
          ctx.fillStyle = isHot ? '#ffffff' : '#e2e8f0';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(lbl, x, ly);
        }

        ctx.restore();
      }
    }

    _emitNodeSelection(node) {
      const nMap = this.adj.get(node.id) || new Map();
      const neighbors = [];
      for (const [otherId, edge] of nMap.entries()) {
        const other = this.nodeById.get(otherId);
        if (!other) continue;
        neighbors.push({ node: other, edge });
      }
      neighbors.sort((a, b) => b.edge.weight - a.edge.weight);
      this.onSelectNode(node, neighbors);
    }

    _bindEvents() {
      const c = this.canvas;
      const getLocal = (e) => {
        const r = c.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
      };

      c.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const pt = getLocal(e);
        this.cam.flying = false;
        this.dragMoved = false;
        this.ptrDown = { x: pt.x, y: pt.y, camX: this.cam.x, camY: this.cam.y };
        const hit = this._hitTestNode(pt.x, pt.y);
        if (hit) {
          this.dragNode = hit;
          c.classList.add('dragging');
        } else {
          this.panning = true;
          c.classList.add('dragging');
        }
        c.setPointerCapture(e.pointerId);
      });

      c.addEventListener('pointermove', (e) => {
        const pt = getLocal(e);
        if (this.dragNode) {
          if (Math.hypot(pt.x - this.ptrDown.x, pt.y - this.ptrDown.y) > 4) this.dragMoved = true;
          const w = this.screenToWorld(pt.x, pt.y);
          this.dragNode.x = w.x;
          this.dragNode.y = w.y;
          this.dragNode.vx = 0;
          this.dragNode.vy = 0;
          this.alpha = Math.max(this.alpha, 0.3);
          return;
        }
        if (this.panning) {
          if (Math.hypot(pt.x - this.ptrDown.x, pt.y - this.ptrDown.y) > 4) this.dragMoved = true;
          this.cam.x = this.ptrDown.camX - (pt.x - this.ptrDown.x) / this.cam.zoom;
          this.cam.y = this.ptrDown.camY - (pt.y - this.ptrDown.y) / this.cam.zoom;
          return;
        }
        const hitN = this._hitTestNode(pt.x, pt.y);
        this.hoverNode = hitN;
        this.hoverEdge = hitN ? null : this._hitTestEdge(pt.x, pt.y);
        c.style.cursor = hitN || this.hoverEdge ? 'pointer' : 'grab';
      });

      const finishPtr = (e) => {
        const pt = getLocal(e);
        const wasDragNode = this.dragNode;
        const moved = this.dragMoved;
        this.dragNode = null;
        this.panning = false;
        c.classList.remove('dragging');

        if (!moved) {
          if (wasDragNode) {
            const now = performance.now();
            if (this.lastClickNodeId === wasDragNode.id && now - this.lastClickTime < 340) {
              wasDragNode.pinned = !wasDragNode.pinned;
              this.lastClickNodeId = null;
            } else {
              this.lastClickNodeId = wasDragNode.id;
              this.lastClickTime = now;
              this.focusNode(wasDragNode.id, false);
            }
          } else {
            const hitEdge = this._hitTestEdge(pt.x, pt.y);
            if (hitEdge) {
              this.selectedEdgeId = hitEdge.id;
              this.selectedNodeId = null;
              this.onSelectEdge(hitEdge, hitEdge.sNode, hitEdge.tNode);
            }
          }
        }
      };

      c.addEventListener('pointerup', finishPtr);
      c.addEventListener('pointercancel', finishPtr);

      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.cam.flying = false;
        const pt = getLocal(e);
        const before = this.screenToWorld(pt.x, pt.y);
        const factor = e.deltaY < 0 ? 1.13 : 0.885;
        this.cam.zoom = Math.max(0.15, Math.min(3.0, this.cam.zoom * factor));
        this._emitZoomChange();
        const after = this.screenToWorld(pt.x, pt.y);
        this.cam.x += before.x - after.x;
        this.cam.y += before.y - after.y;
      }, { passive: false });
    }
  }

  global.UniverseGraphEngine = UniverseGraphEngine;
})(window);
