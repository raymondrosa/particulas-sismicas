(function () {
    'use strict';

    const UTC_DATETIME_FORMAT = new Intl.DateTimeFormat('es-PR', {
        dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC', hour12: false
    });

    function formatUTCDateTime(value) {
        const date = value instanceof Date ? value : new Date(value);
        if (isNaN(date.getTime())) return '';
        return UTC_DATETIME_FORMAT.format(date) + ' UTC';
    }

            function getUSGSURL() {
                const end = new Date();
                const start = new Date(end);
                start.setUTCHours(0, 0, 0, 0);
                start.setUTCDate(start.getUTCDate() - 10);
                const startParam = encodeURIComponent(start.toISOString());
                const endParam = encodeURIComponent(end.toISOString());
                return `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&starttime=${startParam}&endtime=${endParam}&minmagnitude=6&orderby=time`;
            }

            function processEarthquakes(features) {
                const points = [];

                // USGS devuelve del más reciente al más antiguo; se invierte para orden cronológico
                const ordered = (features || []).slice().reverse();

                ordered.forEach(f => {
                    const props = f.properties || {};
                    const mag = props.mag;
                    if (mag === null || mag === undefined || isNaN(mag)) return;
                    points.push({
                        x: props.time,
                        y: mag,
                        place: props.place || 'Ubicación desconocida',
                        depth: f.geometry && f.geometry.coordinates && f.geometry.coordinates.length > 2
                            ? f.geometry.coordinates[2] : null,
                        url: props.url || ''
                    });
                });

                return points;
            }

            function formatHistoryTime(value) {
                if (!value) return '';
                const date = new Date(value);
                if (isNaN(date.getTime())) return '';
                try {
                    return formatUTCDateTime(date);
                } catch (e) {
                    return formatUTCDateTime(date);
                }
            }

            let historySortOrder = 'desc';
            let lastHistoryData = null;
            let lastHistoryQuakes = [];

            function isMolecularOnlyEvent(event) {
                if (event && event.level === 'espectral') return false;
                const groups = Array.isArray(event.groups) ? event.groups : [];
                const variables = Array.isArray(event.variables) ? event.variables : [];
                const groupsOnlyMolecular = groups.length > 0 && groups.every(g => g === 'molecular');
                const varsOnlyMolecular = groups.length === 0 && variables.length > 0 &&
                    variables.every(v => v && v.group === 'molecular');
                return groupsOnlyMolecular || varsOnlyMolecular;
            }

            function formatHistoryDay(value) {
                const date = new Date(value);
                if (isNaN(date.getTime())) return '';
                try {
                    return new Intl.DateTimeFormat('es-PR', {
                        weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC'
                    }).format(date);
                } catch (error) {
                    return formatHistoryTime(value);
                }
            }

            function formatHistoryDuration(milliseconds) {
                const totalMinutes = Math.max(1, Math.round(milliseconds / 60000));
                if (totalMinutes < 60) return totalMinutes + ' min';
                const hours = Math.floor(totalMinutes / 60);
                const minutes = totalMinutes % 60;
                if (hours < 24) return minutes ? hours + ' h ' + minutes + ' min' : hours + ' h';
                const days = Math.floor(hours / 24);
                const remainingHours = hours % 24;
                return remainingHours ? days + ' d ' + remainingHours + ' h' : days + ' d';
            }

            function findNearestQuake(timestamp) {
                let nearest = null;
                let bestDifference = Infinity;
                (lastHistoryQuakes || []).forEach(quake => {
                    const difference = Math.abs(Number(quake.x) - timestamp);
                    if (Number.isFinite(difference) && difference < bestDifference) {
                        bestDifference = difference;
                        nearest = quake;
                    }
                });
                return nearest;
            }

            function appendHistoryDay(list, timestamp) {
                const label = formatHistoryDay(timestamp);
                if (!label) return;
                const day = document.createElement('li');
                day.className = 'history-day';
                day.textContent = label;
                list.appendChild(day);
            }

            function createQuakeHistoryItem(quake) {
                const item = document.createElement('li');
                item.className = 'alert-history-item quake';

                const row = document.createElement('div');
                row.className = 'alert-history-row';
                const level = document.createElement('span');
                level.className = 'alert-history-level';
                level.textContent = '🌎 Sismo M' + Number(quake.y).toFixed(1);
                const when = document.createElement('time');
                when.dateTime = new Date(quake.x).toISOString();
                when.textContent = formatHistoryTime(quake.x);
                row.appendChild(level);
                row.appendChild(when);
                item.appendChild(row);

                const summary = document.createElement('p');
                summary.className = 'alert-history-summary';
                const depth = Number(quake.depth);
                summary.textContent = quake.place + (Number.isFinite(depth) ? ' · Profundidad: ' + depth.toFixed(1) + ' km' : '');
                item.appendChild(summary);

                const nearestAnomaly = (lastHistoryData && Array.isArray(lastHistoryData.events))
                    ? lastHistoryData.events
                        .filter(event => event.timestamp && event.level !== 'espectral' &&
                            !isSingleSampleEvent(event) && !isMolecularOnlyEvent(event))
                        .map(event => ({ event: event, time: Date.parse(event.timestamp) }))
                        .filter(entry => Number.isFinite(entry.time))
                        .sort((a, b) => Math.abs(a.time - Number(quake.x)) - Math.abs(b.time - Number(quake.x)))[0]
                    : null;
                if (nearestAnomaly) {
                    const difference = nearestAnomaly.time - Number(quake.x);
                    const nearestText = document.createElement('p');
                    nearestText.className = 'alert-history-nearest';
                    nearestText.textContent = 'Anomalía más cercana: ' + formatHistoryTime(nearestAnomaly.time) +
                        ' · ' + formatHistoryDuration(Math.abs(difference)) +
                        (difference >= 0 ? ' después del sismo' : ' antes del sismo');
                    item.appendChild(nearestText);
                }

                if (quake.url) {
                    const link = document.createElement('a');
                    link.className = 'alert-history-usgs-link';
                    link.href = quake.url;
                    link.target = '_blank';
                    link.rel = 'noopener noreferrer';
                    link.textContent = 'Ver detalle en USGS ↗';
                    item.appendChild(link);
                }

                return item;
            }

            function createSpectralHistoryItem(event) {
                const item = document.createElement('li');
                item.className = 'alert-history-item spectral';

                const row = document.createElement('div');
                row.className = 'alert-history-row';
                const level = document.createElement('span');
                level.className = 'alert-history-level';
                level.textContent = '📈 Aviso espectral';
                const when = document.createElement('time');
                when.dateTime = event.timestamp || '';
                when.textContent = formatHistoryTime(event.timestamp);
                row.appendChild(level);
                row.appendChild(when);
                item.appendChild(row);

                const peaks = Array.isArray(event.spectralPeaks) ? event.spectralPeaks : [];
                const summary = document.createElement('p');
                summary.className = 'alert-history-summary';
                summary.textContent = peaks.length + ' pico' + (peaks.length === 1 ? '' : 's') +
                    ' espectral' + (peaks.length === 1 ? '' : 'es') + ' significativo' +
                    (peaks.length === 1 ? '' : 's') + ' en la ventana analizada.';
                item.appendChild(summary);

                peaks.forEach(peak => {
                    const frequency = Number(peak.frequency);
                    const amplitude = Number(peak.amplitude);
                    const z = Number(peak.z);
                    const ratio = Number(peak.ratio);
                    const period = Number(peak.period);
                    const frequencyText = Number.isFinite(frequency)
                        ? (frequency * 1000).toFixed(frequency * 1000 < 0.1 ? 4 : 2) + ' mHz'
                        : '—';
                    const periodText = Number.isFinite(period) && period > 0
                        ? (period >= 86400 ? (period / 86400).toFixed(1) + ' d'
                            : (period >= 3600 ? (period / 3600).toFixed(1) + ' h' : (period / 60).toFixed(1) + ' min'))
                        : '—';
                    const amplitudeText = Number.isFinite(amplitude)
                        ? amplitude.toFixed(peak.unit === 'm/s²' ? 4 : 3) + ' ' + (peak.unit || '')
                        : '—';
                    const p = document.createElement('p');
                    p.className = 'alert-history-vars';
                    p.textContent = (peak.label || 'variable') + ' · ' + frequencyText + ' · ' + periodText +
                        ' · amplitud ' + amplitudeText + ' · z=' + (Number.isFinite(z) ? z.toFixed(2) : '—') +
                        ' · ' + (Number.isFinite(ratio) ? ratio.toFixed(2) + '×' : '—');
                    item.appendChild(p);
                });

                if (event.window && event.window.start && event.window.end) {
                    const windowText = document.createElement('p');
                    windowText.className = 'alert-history-nearest';
                    windowText.textContent = 'Ventana FFT: ' + formatHistoryTime(event.window.start) +
                        ' → ' + formatHistoryTime(event.window.end);
                    item.appendChild(windowText);
                }

                const link = document.createElement('a');
                link.className = 'alert-history-usgs-link';
                link.href = 'frecuencias.html';
                link.textContent = 'Ver espectros →';
                item.appendChild(link);
                return item;
            }

            function isSingleSampleEvent(event) {
                if (!event) return false;
                if (event.level === 'muestra_unica') return true;
                return event.level === 'pico' && event.confirmed !== true;
            }

            async function loadSinglePeakFile() {
                const stamp = Date.now();
                const urls = [
                    'picos_visuales.json?t=' + stamp,
                    'https://raw.githubusercontent.com/raymondrosa/particulas-sismicas/main/picos_visuales.json?t=' + stamp
                ];
                for (const url of urls) {
                    try {
                        const response = await fetch(url, { cache: 'no-store' });
                        if (!response.ok) continue;
                        const data = await response.json();
                        return Array.isArray(data.peaks) ? data.peaks : [];
                    } catch (error) {
                        // Probar la siguiente fuente
                    }
                }
                return [];
            }

            function renderSinglePeaks(legacyEvents, filePeaks) {
                const list = document.getElementById('singlePeakList');
                const count = document.getElementById('singlePeakCount');
                if (!list) return;
                list.innerHTML = '';
                const entries = [];
                (legacyEvents || []).forEach(event => {
                    (event.variables || []).forEach(variable => {
                        entries.push({
                            timestamp: event.timestamp,
                            label: variable.label,
                            unit: variable.unit,
                            value: variable.lastValue,
                            baseline: variable.baseline,
                            delta: variable.delta,
                            z: variable.z,
                            direction: variable.direction || event.direction
                        });
                    });
                });
                (filePeaks || []).forEach(peak => {
                    entries.push({
                        timestamp: peak.timestamp,
                        label: peak.label,
                        unit: peak.unit,
                        value: peak.value,
                        baseline: peak.baseline,
                        delta: peak.delta,
                        z: peak.z,
                        direction: peak.direction
                    });
                });
                entries.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
                if (count) count.textContent = entries.length + ' pico' + (entries.length === 1 ? '' : 's');
                if (!entries.length) {
                    const empty = document.createElement('li');
                    empty.className = 'alert-history-empty';
                    empty.textContent = 'Sin picos de una muestra registrados.';
                    list.appendChild(empty);
                    return;
                }
                entries.slice(0, 100).forEach(entry => {
                    const item = document.createElement('li');
                    item.className = 'single-peak-item';
                    const badge = document.createElement('span');
                    badge.className = 'single-peak-label';
                    badge.textContent = entry.label || 'variable';
                    const time = document.createElement('time');
                    time.dateTime = entry.timestamp || '';
                    time.textContent = formatHistoryTime(entry.timestamp);
                    const value = document.createElement('span');
                    const unit = entry.unit || '';
                    const val = Number(entry.value);
                    value.textContent = (Number(entry.delta) >= 0 ? '↑ +' : '↓ ') +
                        (Number.isFinite(val) ? val.toFixed(unit === 'm/s²' ? 4 : 0) : '—') +
                        (unit ? ' ' + unit : '') +
                        (Number.isFinite(Number(entry.delta)) ? ' (Δ ' + (Number(entry.delta) >= 0 ? '+' : '') + Number(entry.delta).toFixed(unit === 'm/s²' ? 4 : 1) + ')' : '');
                    const z = document.createElement('span');
                    z.className = 'single-peak-z';
                    z.textContent = 'z=' + (Number.isFinite(Number(entry.z)) ? Number(entry.z).toFixed(2) : '—');
                    item.appendChild(badge);
                    item.appendChild(time);
                    item.appendChild(value);
                    item.appendChild(z);
                    list.appendChild(item);
                });
            }

            function renderAlertHistory(data, quakeData, singleFilePeaks) {
                const list = document.getElementById('alertHistoryList');
                const time = document.getElementById('alertHistoryTime');
                const counts = document.getElementById('alertHistoryCounts');
                const allEvents = (data && Array.isArray(data.events) ? data.events : [])
                    .filter(event => !isMolecularOnlyEvent(event))
                    .filter(event => Number.isFinite(Date.parse(event.timestamp)));
                const singleEvents = allEvents.filter(isSingleSampleEvent);
                const events = allEvents.filter(event => !isSingleSampleEvent(event));
                renderSinglePeaks(singleEvents, singleFilePeaks);
                if (!list) return;
                list.innerHTML = '';

                lastHistoryData = data || { events: [] };
                lastHistoryQuakes = Array.isArray(quakeData) ? quakeData : [];

                const quakes = lastHistoryQuakes.filter(quake => Number.isFinite(Number(quake.x)) && Number.isFinite(Number(quake.y)));
                const sortedAlerts = events.slice().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
                const latestAlert = sortedAlerts.length ? sortedAlerts[sortedAlerts.length - 1] : null;

                if (time) {
                    time.textContent = latestAlert
                        ? 'Último aviso: ' + formatHistoryTime(latestAlert.timestamp)
                        : 'Sin avisos registrados';
                }
                if (counts) {
                    const anomalyCount = events.filter(event => event.level !== 'espectral').length;
                    const spectralCount = events.length - anomalyCount;
                    counts.textContent = anomalyCount + ' anomalía' + (anomalyCount === 1 ? '' : 's') +
                        (spectralCount ? ' · ' + spectralCount + ' espectral' + (spectralCount === 1 ? '' : 'es') : '') +
                        ' · ' + quakes.length + ' sismo' + (quakes.length === 1 ? '' : 's') + ' M≥6';
                }

                const entries = [];
                events.forEach(event => entries.push({
                    kind: event.level === 'espectral' ? 'spectral' : 'anomaly',
                    timestamp: Date.parse(event.timestamp),
                    event: event
                }));
                quakes.forEach(quake => entries.push({
                    kind: 'quake',
                    timestamp: Number(quake.x),
                    quake: quake
                }));

                if (!entries.length) {
                    const empty = document.createElement('li');
                    empty.className = 'alert-history-empty';
                    empty.textContent = 'Aún no hay anomalías ni sismos M≥6 en el periodo. El historial se actualiza automáticamente cada 10 minutos.';
                    list.appendChild(empty);
                    return;
                }

                entries.sort((a, b) => historySortOrder === 'asc'
                    ? a.timestamp - b.timestamp
                    : b.timestamp - a.timestamp);

                let lastDay = '';
                entries.slice(0, 80).forEach(entry => {
                    const day = formatHistoryDay(entry.timestamp);
                    if (day && day !== lastDay) {
                        appendHistoryDay(list, entry.timestamp);
                        lastDay = day;
                    }

                    if (entry.kind === 'spectral') {
                        list.appendChild(createSpectralHistoryItem(entry.event));
                        return;
                    }

                    if (entry.kind === 'quake') {
                        list.appendChild(createQuakeHistoryItem(entry.quake));
                        return;
                    }

                    const event = entry.event;
                    const coreVariables = (event.variables || []).filter(v => v && v.group !== 'molecular');
                    const coreGroups = (event.groups || []).filter(g => g !== 'molecular');
                    const item = document.createElement('li');
                    item.className = 'alert-history-item ' + (event.level === 'pico' ? 'pico' : 'alerta');
                    const row = document.createElement('div');
                    row.className = 'alert-history-row';
                    const level = document.createElement('span');
                    level.className = 'alert-history-level';
                    level.textContent = event.level === 'pico' ? '⚡ Anomalía puntual' : '⚠️ Anomalía multivariable';
                    const when = document.createElement('time');
                    when.dateTime = event.timestamp || '';
                    when.textContent = formatHistoryTime(event.timestamp);
                    row.appendChild(level);
                    row.appendChild(when);
                    item.appendChild(row);

                    const direction = event.direction === 'down' ? 'a la baja' : (event.direction === 'up' ? 'al alza' : 'mixta');
                    const summarize = coreGroups.map(g => g === 'particulas' ? 'partículas' : (g === 'aceleracion' ? 'aceleración' : g)).join(' y ');
                    const summary = document.createElement('p');
                    summary.className = 'alert-history-summary';
                    summary.textContent = (event.level === 'pico' ? 'Anomalía ' + direction : 'Variación ' + direction) + (summarize ? ' en ' + summarize : '') + '.';
                    item.appendChild(summary);

                    if (event.reconstructed) {
                        const rec = document.createElement('p');
                        rec.className = 'alert-history-nearest';
                        rec.textContent = 'Reconstruido retrospectivamente con los datos históricos.';
                        item.appendChild(rec);
                    }

                    const nearest = findNearestQuake(entry.timestamp);
                    if (nearest) {
                        const difference = entry.timestamp - Number(nearest.x);
                        const nearestText = document.createElement('p');
                        nearestText.className = 'alert-history-nearest';
                        nearestText.textContent = 'Sismo más cercano: M' + Number(nearest.y).toFixed(1) +
                            ' · ' + formatHistoryTime(nearest.x) +
                            ' · ' + formatHistoryDuration(Math.abs(difference)) +
                            (difference >= 0 ? ' antes del aviso' : ' después del aviso');
                        item.appendChild(nearestText);
                    }

                    if (coreVariables.length) {
                        const vars = document.createElement('p');
                        vars.className = 'alert-history-vars';
                        vars.textContent = 'Variables: ' + coreVariables.map(v => v.label).join(', ');
                        item.appendChild(vars);
                    }

                    const details = document.createElement('details');
                    details.className = 'alert-history-details';
                    const calcSummary = document.createElement('summary');
                    calcSummary.textContent = 'Ver cálculo';
                    details.appendChild(calcSummary);
                    const math = document.createElement('div');
                    math.className = 'alert-history-math';

                    const fmt = (value, unit) => {
                        const n = Number(value);
                        if (!Number.isFinite(n)) return '—';
                        if (unit === 'm/s²') return n.toFixed(4);
                        const a = Math.abs(n);
                        if (a >= 100) return n.toFixed(1);
                        if (a >= 10) return n.toFixed(2);
                        return n.toFixed(3);
                    };
                    const stateName = state => state === 'strong' ? 'fuerte'
                        : (state === 'watch' ? 'vigilancia' : (state === 'spike' ? 'pico' : 'normal'));

                    const lines = ['Δ_R = m_R − m_B;  z_R = Δ_R / s_B;  Δ_t = x_t − m_B;  z_t = Δ_t / s_B'];
                    coreVariables.forEach(v => {
                        const parts = [];
                        if (Number.isFinite(Number(v.baseline))) parts.push(`m_B=${fmt(v.baseline, v.unit)}${v.unit ? ' ' + v.unit : ''}`);
                        if (Number.isFinite(Number(v.recentMedian))) parts.push(`m_R=${fmt(v.recentMedian, v.unit)}${v.unit ? ' ' + v.unit : ''}`);
                        if (Number.isFinite(Number(v.lastValue))) parts.push(`x_t=${fmt(v.lastValue, v.unit)}${v.unit ? ' ' + v.unit : ''}`);
                        if (Number.isFinite(Number(v.delta))) parts.push(`Δ=${fmt(v.delta, v.unit)}`);
                        if (Number.isFinite(Number(v.sigma))) parts.push(`s_B=${fmt(v.sigma, v.unit)}`);
                        if (Number.isFinite(Number(v.z))) parts.push(`z=${fmt(v.z)}`);
                        if (Number.isFinite(Number(v.zThreshold)) && Number(v.zThreshold) > 0) parts.push(`|z|≥${fmt(v.zThreshold)}`);
                        if (Number.isFinite(Number(v.minDelta))) parts.push(`δ_min=${fmt(v.minDelta, v.unit)}`);
                        if (v.relative !== null && v.relative !== undefined && Number.isFinite(Number(v.relative))) parts.push(`cambio=${(Number(v.relative) * 100).toFixed(2)}%`);
                        lines.push(`• ${v.label || 'variable'} [${stateName(v.state)}]: ${parts.join(' · ') || 'sin detalle numérico'}`);
                    });
                    math.textContent = lines.join('\n');
                    details.appendChild(math);
                    item.appendChild(details);

                    list.appendChild(item);
                });
            }

            async function loadLastRevision() {
                const el = document.getElementById('alertHistoryCheck');
                if (!el) return;
                try {
                    const url = 'https://api.github.com/repos/raymondrosa/particulas-sismicas/actions/workflows/actualizar-alertas.yml/runs?per_page=1';
                    const response = await fetch(url, { cache: 'no-store' });
                    if (!response.ok) throw new Error('HTTP ' + response.status);
                    const data = await response.json();
                    const run = data.workflow_runs && data.workflow_runs[0];
                    if (!run) throw new Error('sin ejecuciones');
                    const when = run.updated_at || run.created_at;
                    const estado = run.conclusion === 'success' ? 'exitosa'
                        : (run.conclusion === 'failure' ? 'fallida' : 'en curso');
                    el.textContent = 'Última revisión: ' + formatHistoryTime(when) + ' (' + estado + ')';
                } catch (error) {
                    el.textContent = '';
                }
            }

            async function loadAlertHistory() {
                const list = document.getElementById('alertHistoryList');
                if (!list) return;
                try {
                    if (typeof fetch !== 'function') throw new Error('fetch no disponible');
                    const stamp = Date.now();
                    const urls = [
                        'alertas.json?t=' + stamp,
                        'https://raw.githubusercontent.com/raymondrosa/particulas-sismicas/main/alertas.json?t=' + stamp
                    ];
                    let best = null;
                    let bestTime = -Infinity;
                    for (const url of urls) {
                        try {
                            const response = await fetch(url, { cache: 'no-store' });
                            if (!response.ok) continue;
                            const data = await response.json();
                            const t = data && data.updated_at ? new Date(data.updated_at).getTime() : 0;
                            if (!best || (Number.isFinite(t) && t > bestTime)) {
                                best = data;
                                bestTime = Number.isFinite(t) ? t : 0;
                            }
                        } catch (e) {
                            // Probar la siguiente fuente
                        }
                    }
                    let quakes = [];
                    try {
                        const quakeResponse = await fetch(getUSGSURL(), { cache: 'no-store' });
                        if (quakeResponse.ok) {
                            const quakeData = await quakeResponse.json();
                            quakes = processEarthquakes(quakeData.features || []);
                        }
                    } catch (error) {
                        // El historial de anomalías sigue disponible aunque USGS falle.
                    }
                    let singlePeaks = [];
                    try {
                        singlePeaks = await loadSinglePeakFile();
                    } catch (error) {
                        singlePeaks = [];
                    }
                    window.__singlePeaks = singlePeaks;
                    lastHistoryData = best;
                    lastHistoryQuakes = quakes;
                    if (!best && !quakes.length && !singlePeaks.length) throw new Error('sin datos');
                    renderAlertHistory(best, quakes, singlePeaks);
                } catch (error) {
                    list.innerHTML = '';
                    const empty = document.createElement('li');
                    empty.className = 'alert-history-empty';
                    empty.textContent = 'El historial todavía no está disponible. Se actualizará cuando el sistema registre el primer aviso.';
                    list.appendChild(empty);
                }
            }


    function init() {
        loadAlertHistory();
        loadLastRevision();

        const historyAsc = document.getElementById('historySortAsc');
        const historyDesc = document.getElementById('historySortDesc');
        const setHistoryOrder = order => {
            historySortOrder = order;
            if (historyAsc) historyAsc.classList.toggle('active', order === 'asc');
            if (historyDesc) historyDesc.classList.toggle('active', order === 'desc');
            renderAlertHistory(lastHistoryData, lastHistoryQuakes, window.__singlePeaks || []);
        };
        if (historyAsc) historyAsc.addEventListener('click', () => setHistoryOrder('asc'));
        if (historyDesc) historyDesc.addEventListener('click', () => setHistoryOrder('desc'));
        setInterval(() => { loadAlertHistory(); loadLastRevision(); }, 600000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
