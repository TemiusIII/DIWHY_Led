(() => {
    'use strict';

    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
    const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const html = document.documentElement;

    const store = {
        get(key) { try { return localStorage.getItem(key); } catch { return null; } },
        set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
        del(key) { try { localStorage.removeItem(key); } catch { /* private mode */ } },
    };

    const state = JSON.parse($('#boot').textContent);
    // state = { led_mode, speed, brightness, custom_color: '#RRGGBB', ripple: { hue_gap, hue_range, ripple_step } }

    // ------------------------------------------------------------------ helpers

    let dragging = 0;       // how many controls are being dragged right now
    let lastTouch = 0;
    const touch = () => { lastTouch = Date.now(); };
    // while the user is busy we don't let the periodic sync overwrite their controls
    const busy = () => dragging > 0 || Date.now() - lastTouch < 1500;

    let toastTimer = null;
    function toast(message) {
        const el = $('#toast');
        el.textContent = message;
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
    }

    async function api(url, body) {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!res.ok) {
            let message = res.statusText;
            try { message = (await res.json()).error || message; } catch { /* not json */ }
            throw new Error(message);
        }
        return res.json();
    }

    function fail(error) {
        toast('Ошибка: ' + (error && error.message ? error.message : 'нет связи'));
        poll();   // put the controls back to what the server really has
    }

    // send at most one request per `ms` while dragging, and always send the final value
    function makeSender(send, ms = 120) {
        let last = 0, timer = null, pending;
        const run = () => { timer = null; last = Date.now(); send(pending); };
        return {
            push(value) {
                pending = value;
                const wait = ms - (Date.now() - last);
                if (wait <= 0) { clearTimeout(timer); run(); }
                else if (!timer) timer = setTimeout(run, wait);
            },
            flush() { if (timer) { clearTimeout(timer); run(); } },
        };
    }

    // ------------------------------------------------------------------ colour maths

    function hsv2rgb(h, s, v) {
        const f = (n, k = (n + h / 60) % 6) => v - v * s * Math.max(Math.min(k, 4 - k, 1), 0);
        return [f(5), f(3), f(1)].map(x => Math.round(x * 255));
    }

    function rgb2hsv(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
        let h = 0;
        if (d) {
            if (max === r) h = ((g - b) / d) % 6;
            else if (max === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h *= 60;
            if (h < 0) h += 360;
        }
        return { h, s: max ? d / max : 0, v: max };
    }

    const toHex = (r, g, b) => '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
    const parseHex = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

    // ------------------------------------------------------------------ modes

    const modeButtons = $$('.mode');

    function renderMode() {
        for (const button of modeButtons) {
            const on = Number(button.dataset.mode) === state.led_mode;
            button.classList.toggle('is-active', on);
            button.setAttribute('aria-pressed', String(on));
        }
        $('#color-hint').hidden = state.led_mode === 5;
        renderAccent();
    }

    function setMode(mode) {
        if (state.led_mode === mode) return;
        state.led_mode = mode;
        touch();
        renderMode();
        api(`/set_mode/${mode}`).catch(fail);
    }

    modeButtons.forEach(button => button.addEventListener('click', () => setMode(Number(button.dataset.mode))));
    $('#color-hint').addEventListener('click', () => setMode(5));

    // ------------------------------------------------------------------ colour picker

    const hsv = { h: 0, s: 0, v: 1 };
    const sv = $('#sv'), hueBar = $('#hue');

    const currentHex = () => toHex(...hsv2rgb(hsv.h, hsv.s, hsv.v));

    function setHsvFromHex(hex) {
        const next = rgb2hsv(...parseHex(hex));
        hsv.s = next.s;
        hsv.v = next.v;
        if (next.s > 0 && next.v > 0) hsv.h = next.h;   // grey/black have no hue: keep the old one
    }

    function renderColor() {
        const hex = currentHex();
        sv.style.setProperty('--h', hsv.h.toFixed(0));
        $('#sv-thumb').style.left = (hsv.s * 100) + '%';
        $('#sv-thumb').style.top = ((1 - hsv.v) * 100) + '%';
        $('#hue-thumb').style.top = (hsv.h / 360 * 100) + '%';
        $('#swatch').style.background = hex;
        $('#hex').textContent = hex;
        html.style.setProperty('--picked', hex);
    }

    // the page accent follows the strip colour (custom-colour mode only)
    function renderAccent() {
        let accent = '#f72585';
        if (state.led_mode === 5) {
            accent = toHex(...hsv2rgb(hsv.h, hsv.s, Math.max(hsv.v, 0.75)));
        }
        html.style.setProperty('--accent', accent);
    }

    const colorSender = makeSender(hex => api('/set_color', { color: hex }).catch(fail));

    function picked(final) {
        state.custom_color = currentHex();
        renderColor();
        colorSender.push(state.custom_color);
        if (final) { colorSender.flush(); renderAccent(); }
    }

    function dragArea(el, onPoint) {
        let active = false;
        const point = event => {
            const rect = el.getBoundingClientRect();
            onPoint(clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height));
        };
        const finish = event => {
            if (!active) return;
            active = false;
            dragging--;
            if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId);
            touch();
            picked(true);
        };
        el.addEventListener('pointerdown', event => {
            active = true;
            dragging++;
            el.setPointerCapture(event.pointerId);
            touch();
            point(event);
        });
        el.addEventListener('pointermove', event => { if (active) { touch(); point(event); } });
        el.addEventListener('pointerup', finish);
        el.addEventListener('pointercancel', finish);
    }

    dragArea(sv, (x, y) => { hsv.s = x; hsv.v = 1 - y; picked(false); });
    dragArea(hueBar, (x, y) => { hsv.h = y * 360; picked(false); });

    $$('.preset').forEach(button => button.addEventListener('click', () => {
        touch();
        setHsvFromHex(button.dataset.color);
        picked(true);
    }));

    // ------------------------------------------------------------------ sliders

    function bindSlider(input, output, { toValue = x => x, toPos = x => x, format = x => String(x), commit, send }) {
        const sender = makeSender(value => send(value).catch(fail));
        let active = false;
        const paint = () => {
            const min = Number(input.min), span = Number(input.max) - min;
            input.style.setProperty('--fill', ((Number(input.value) - min) / span * 100) + '%');
            output.textContent = format(toValue(Number(input.value)));
        };
        input.addEventListener('pointerdown', () => { if (!active) { active = true; dragging++; } });
        const release = () => { if (active) { active = false; dragging--; touch(); } };
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
        input.addEventListener('input', () => {
            touch();
            const value = toValue(Number(input.value));
            commit(value);
            paint();
            sender.push(value);
        });
        input.addEventListener('change', () => sender.flush());
        paint();
        return { set(value) { input.value = toPos(value); paint(); } };
    }

    // Speed is the delay between frames (0..1000 ms). Fast settings are the interesting ones,
    // so the slider is quadratic: the left half covers 0..250 ms with fine steps.
    const speedSlider = bindSlider($('#spd'), $('#spd-out'), {
        toValue: pos => Math.round(pos * pos / 1000),
        toPos: delay => Math.round(Math.sqrt(delay * 1000)),
        format: value => value + ' мс',
        commit: value => { state.speed = value; },
        send: value => api('/set_speed', { speed: value }),
    });
    speedSlider.set(state.speed);

    const brightnessSlider = bindSlider($('#bri'), $('#bri-out'), {
        format: value => Math.round(value / 255 * 100) + '%',
        commit: value => { state.brightness = value; },
        send: value => api('/set_brightness', { brightness: value }),
    });

    const rippleSliders = {};
    $$('input[data-param]').forEach(input => {
        const key = input.dataset.param;
        rippleSliders[key] = bindSlider(input, $(`#rp-${key}-out`), {
            commit: value => { state.ripple[key] = value; },
            send: value => api('/update_slider', { slider_name: key, slider_value: value }),
        });
    });

    // ------------------------------------------------------------------ sync with the server + heartbeat

    function applyState(next) {
        Object.assign(state, { led_mode: next.led_mode, speed: next.speed, brightness: next.brightness, custom_color: next.custom_color });
        Object.assign(state.ripple, next.ripple);
        if (next.custom_color !== currentHex()) setHsvFromHex(next.custom_color);
        renderColor();
        renderMode();
        speedSlider.set(state.speed);
        brightnessSlider.set(state.brightness);
        for (const key in rippleSliders) rippleSliders[key].set(state.ripple[key]);
    }

    function formatDuration(seconds) {
        if (seconds < 60) return seconds + 'с';
        if (seconds < 3600) return Math.floor(seconds / 60) + 'м ' + (seconds % 60) + 'с';
        return Math.floor(seconds / 3600) + 'ч ' + Math.floor(seconds % 3600 / 60) + 'м';
    }

    function renderStatus(data) {
        const pulse = $('#pulse'), text = $('#status-text'), box = $('#status');
        if (!data) {
            pulse.dataset.state = 'down';
            text.textContent = 'нет связи с сервером';
            box.title = '';
        } else if (data.count === 0) {
            pulse.dataset.state = 'idle';
            text.textContent = 'плата не подключена';
            box.title = 'ни один websocket не открыт';
        } else {
            const youngest = Math.min(...data.boards.map(b => b.connected_for));
            pulse.dataset.state = 'ok';
            text.textContent = (data.count > 1 ? `платы онлайн: ${data.count}` : 'плата онлайн') + ' · ' + formatDuration(youngest);
            box.title = data.boards.map(b => `${b.ip} - ${formatDuration(b.connected_for)}`).join('\n');
        }
    }

    async function poll() {
        try {
            const res = await fetch('/api/status', { cache: 'no-store' });
            if (!res.ok) throw new Error(res.statusText);
            const data = await res.json();
            renderStatus(data);
            if (!busy()) applyState(data.state);
        } catch {
            renderStatus(null);
        }
    }

    // ------------------------------------------------------------------ layout: dots + animation for the swipe pager

    const pager = $('#pager');
    const cards = $$('.card');
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    const dots = cards.map((card, index) => {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'dot';
        dot.setAttribute('aria-label', card.dataset.title);
        dot.addEventListener('click', () => card.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' }));
        $('#dots').appendChild(dot);
        return dot;
    });

    function setActive(card) {
        cards.forEach((c, i) => {
            const on = c === card;
            c.classList.toggle('is-active', on);
            dots[i].setAttribute('aria-current', String(on));
        });
    }

    setActive(cards[0]);
    const cardObserver = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) setActive(entry.target);
    }, { threshold: 0.6 });
    cards.forEach(card => cardObserver.observe(card));

    // keep the layout in sync when the window is resized / rotated (unless forced with ?layout=)
    const forcedLayout = new URLSearchParams(location.search).get('layout');
    if (forcedLayout !== 'pager' && forcedLayout !== 'grid') {
        const short = matchMedia('(max-height: 520px)');
        short.addEventListener('change', () => {
            html.dataset.layout = short.matches ? 'pager' : 'grid';
            if (short.matches) pager.focus({ preventScroll: true });
        });
    }
    if (html.dataset.layout === 'pager') pager.focus({ preventScroll: true });   // arrow keys / PageUp / PageDown work

    // ------------------------------------------------------------------ effects: sakura + weak-device detection

    const TIERS = [
        { name: 'выкл', limit: 0, interval: 0 },
        { name: 'лайт', limit: 3, interval: 1700 },
        { name: 'макс', limit: 10, interval: 700 },
    ];

    const sakura = (() => {
        const root = $('#sakura');
        let limit = 0, interval = 700, timer = null;

        function spawn() {
            if (document.hidden || root.childElementCount >= limit) return;
            const el = document.createElement('i');
            const size = 10 + Math.random() * 15;
            el.className = 'sakura';
            el.style.width = el.style.height = size + 'px';
            el.style.setProperty('--x', Math.round(Math.random() * innerWidth) + 'px');
            el.style.setProperty('--drift', Math.round(Math.random() * 120 - 60) + 'px');
            el.style.setProperty('--fall', (innerHeight + 60) + 'px');
            el.style.setProperty('--dur', (3 + Math.random() * 3).toFixed(1) + 's');
            el.addEventListener('animationend', () => el.remove(), { once: true });
            root.appendChild(el);
        }

        function loop() {
            clearTimeout(timer);
            if (!limit) return;
            spawn();
            timer = setTimeout(loop, interval * (0.7 + Math.random() * 0.6));
        }

        return {
            configure(nextLimit, nextInterval) {
                limit = nextLimit;
                interval = nextInterval;
                clearTimeout(timer);
                while (root.childElementCount > limit) root.firstChild.remove();
                if (limit) loop();
            },
            pause() { clearTimeout(timer); },
            resume() { if (limit) loop(); },
        };
    })();

    let tier = 2;
    function applyTier(next) {
        tier = next;
        html.dataset.fx = String(next);
        sakura.configure(TIERS[next].limit, TIERS[next].interval);
        renderFxButton();
    }

    // average fps over `ms`, or null if the tab was in the background
    function measureFps(ms) {
        return new Promise(resolve => {
            let start = null, last = 0, frames = 0, skip = 3;   // skip the first frames: they are always slow
            const tick = now => {
                if (document.hidden) return resolve(null);
                if (start === null) { start = now; last = now; }
                else if (skip > 0) { skip--; start = now; last = now; }
                else { frames++; last = now; }
                if (now - start < ms) requestAnimationFrame(tick);
                else resolve(frames / ((last - start) / 1000));
            };
            requestAnimationFrame(tick);
        });
    }

    function guessStartTier() {
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) return 0;
        let guess = 2;
        const cores = navigator.hardwareConcurrency || 4;
        const memory = navigator.deviceMemory || 4;
        const linuxArm = /Linux (arm|aarch)/i.test(navigator.platform || '') && !/Android/i.test(navigator.userAgent);
        if (cores <= 2 || memory <= 2 || linuxArm) guess = 1;       // Raspberry Pi and friends start light
        const remembered = Number(store.get('diwhy.fxAuto'));
        if (store.get('diwhy.fxAuto') !== null && remembered >= 0 && remembered <= 2) guess = Math.min(guess, remembered);
        return guess;
    }

    let tuneId = 0;
    async function autoTune() {
        const id = ++tuneId;
        let current = guessStartTier();
        applyTier(current);
        for (let attempt = 0; attempt < 8 && current > 0; attempt++) {
            await sleep(1200);
            if (id !== tuneId) return;
            const fps = await measureFps(1800);
            if (id !== tuneId) return;
            if (fps === null) continue;                     // background tab - look again later
            if (fps >= 32) break;                           // smooth enough, keep it
            current--;                                      // too slow: one step down, then measure again
            applyTier(current);
            store.set('diwhy.fxAuto', String(current));
        }
    }

    const FX_ORDER = ['auto', 'high', 'low', 'off'];
    const FX_LABEL = { auto: 'авто', high: 'макс', low: 'лайт', off: 'выкл' };
    let fxMode = FX_ORDER.includes(store.get('diwhy.fx')) ? store.get('diwhy.fx') : 'auto';

    function renderFxButton() {
        $('#fx-btn').textContent = 'FX: ' + FX_LABEL[fxMode] + (fxMode === 'auto' ? ' · ' + TIERS[tier].name : '');
    }

    function applyFxMode() {
        tuneId++;                                           // cancel a running auto-tune
        if (fxMode === 'auto') autoTune();
        else applyTier({ high: 2, low: 1, off: 0 }[fxMode]);
        renderFxButton();
    }

    $('#fx-btn').addEventListener('click', () => {
        fxMode = FX_ORDER[(FX_ORDER.indexOf(fxMode) + 1) % FX_ORDER.length];
        store.set('diwhy.fx', fxMode);
        if (fxMode === 'auto') store.del('diwhy.fxAuto');   // measure again from scratch
        applyFxMode();
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) sakura.pause();
        else { sakura.resume(); poll(); }
    });

    // ------------------------------------------------------------------ start

    setHsvFromHex(state.custom_color);
    renderColor();
    renderMode();
    applyFxMode();
    poll();
    setInterval(() => { if (!document.hidden) poll(); }, 2000);
})();
