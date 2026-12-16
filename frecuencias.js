(function() {
    'use strict';

    const CHANNEL1 = 2439912;
    const KEY1 = 'BCX6UVTLQZ7VMK4F';
    const CHANNEL2 = 2972050;
    const KEY2 = '8LMMRSTHHX26Z4MI';
    const GRAVITY_PR = 9.78;
    const ACCEL_ZERO_DEFAULT = { x: 0.12, y: -1.88, z: 9.14 };

    const FFT_SIZE = 4096;
    const SAMPLE_SECONDS = 120;
    const MIN_COVERAGE_MS = 10 * 60 * 1000;

    const AXIS_COLOR = '#334155';
    const GRID_COLOR = 'rgba(15, 23, 42, 0.12)';

    const SERIES = [
        { id: 'realParticles', label: 'Partículas reales', unit: 'u', channel: 1, field: 'field1', color: '#36A2EB' },
        { id: 'imaginaryParticles', label: 'Partículas imaginarias', unit: 'u', channel: 1, field: 'field2', color: '#FF6384' },
        { id: 'molecularPhysics', label: 'Física molecular', unit: 'u', channel: 1, field: 'field3', color: '#4BC0C0' },
        { id: 'xCoord', label: 'Coord. x', unit: 'u', channel: 1, field: 'field4', color: '#FF9F40' },
        { id: 'yCoord', label: 'Coord. y', unit: 'u', channel: 1, field: 'field5', color: '#9966FF' },
        { id: 'zCoord', label: 'Coord. z', unit: 'u', channel: 1, field: 'field6', color: '#FFCD56' },
        { id: 'angle', label: 'Ángulo', unit: '°', channel: 1, field: 'field7', color: '#C9CBCF' },
        { id: 'accelX', label: 'Aceleración X', unit: 'm/s²', channel: 2, field: '_ax', color: '#FF5733' },
        { id: 'accelY', label: 'Aceleración Y', unit: 'm/s²', channel: 2, field: '_ay', color: '#33FF57' },
        { id: 'accelZ', label: 'Aceleración Z', unit: 'm/s²', channel: 2, field: '_az', color: '#5733FF' },
        { id: 'accelResult', label: 'Aceleración resultante', unit: 'm/s²', channel: 2, field: '_ares', color: '#FF33A1' }
    ];

    const chartInstances = {};

    function median(values) {
        if (!values.length) return NaN;
        const sorted = values.slice().sort((a, b) => a - b);
        const n = sorted.length;
        return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
    }

    function fetchJSON(url) {
        return fetch(url, { cache: 'no-store' }).then(response => {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
        });
    }

    function calibrate(feeds, offsets) {
        return (feeds || []).map(feed => {
            const ax = parseFloat(feed.field1);
            const ay = parseFloat(feed.field2);
            const az = parseFloat(feed.field3);
            if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)) {
                return Object.assign({}, feed);
            }
            const dx = ax - offsets.x;
            const dy = ay - offsets.y;
            const dz = az - offsets.z;
            return Object.assign({}, feed, {
                _ax: dx,
                _ay: dy,
                _az: dz,
                _ares: Math.sqrt(dx * dx + dy * dy + (dz + GRAVITY_PR) * (dz + GRAVITY_PR))
            });
        });
    }

    function toRaw(feeds, field) {
        const raw = [];
        (feeds || []).forEach(feed => {
            const value = parseFloat(feed[field]);
            const time = Date.parse(feed.created_at);
            if (Number.isFinite(value) && Number.isFinite(time)) raw.push([time, value]);
        });
        raw.sort((a, b) => a[0] - b[0]);
        return raw;
    }

    function resample(raw, startMs, endMs, count) {
        if (!raw.length) return null;
        const values = new Array(count);
        const dtMs = (endMs - startMs) / (count - 1);
        let covered = 0;
        let pointer = 0;
        for (let i = 0; i < count; i++) {
            const target = startMs + i * dtMs;
            while (pointer < raw.length - 1 && raw[pointer + 1][0] <= target) pointer++;
            const left = raw[pointer];
            const right = raw[Math.min(pointer + 1, raw.length - 1)];
            let value;
            if (target <= left[0]) {
                value = left[1];
            } else if (target >= right[0]) {
                value = right[1];
            } else {
                const span = right[0] - left[0];
                value = span > 0
                    ? left[1] + (right[1] - left[1]) * ((target - left[0]) / span)
                    : left[1];
            }
            values[i] = value;
            const nearest = Math.min(Math.abs(target - left[0]), Math.abs(target - right[0]));
            if (nearest <= MIN_COVERAGE_MS) covered++;
        }
        return { values: values, coverage: covered / count };
    }

    function fft(real, imag) {
        const n = real.length;
        let j = 0;
        for (let i = 1; i < n; i++) {
            let bit = n >> 1;
            while (j & bit) {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
            if (i < j) {
                const tr = real[i]; real[i] = real[j]; real[j] = tr;
                const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
            }
        }
        for (let length = 2; length <= n; length <<= 1) {
            const angle = -2 * Math.PI / length;
            const wReal = Math.cos(angle);
            const wImag = Math.sin(angle);
            for (let start = 0; start < n; start += length) {
                let curReal = 1;
                let curImag = 0;
                for (let k = 0; k < length / 2; k++) {
                    const even = start + k;
                    const odd = even + length / 2;
                    const tReal = real[odd] * curReal - imag[odd] * curImag;
                    const tImag = real[odd] * curImag + imag[odd] * curReal;
                    real[odd] = real[even] - tReal;
                    imag[odd] = imag[even] - tImag;
                    real[even] += tReal;
                    imag[even] += tImag;
                    const nextReal = curReal * wReal - curImag * wImag;
                    curImag = curReal * wImag + curImag * wReal;
                    curReal = nextReal;
                }
            }
        }
    }

    function spectrum(values) {
        const n = values.length;
        let sumX = 0;
        let sumY = 0;
        let sumXX = 0;
        let sumXY = 0;
        for (let i = 0; i < n; i++) {
            sumX += i;
            sumY += values[i];
            sumXX += i * i;
            sumXY += i * values[i];
        }
        const denominator = n * sumXX - sumX * sumX;
        const slope = denominator ? (n * sumXY - sumX * sumY) / denominator : 0;
        const intercept = (sumY - slope * sumX) / n;

        const real = new Array(n);
        const imag = new Array(n);
        let windowSum = 0;
        for (let i = 0; i < n; i++) {
            const window = 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
            real[i] = (values[i] - (intercept + slope * i)) * window;
            imag[i] = 0;
            windowSum += window;
        }
        fft(real, imag);

        const half = n / 2;
        const df = 1 / (n * SAMPLE_SECONDS);
        const freqs = [];
        const amps = [];
        for (let k = 1; k <= half; k++) {
            freqs.push(k * df);
            amps.push(2 * Math.hypot(real[k], imag[k]) / windowSum);
        }
        return { freqs: freqs, amps: amps, df: df, nyquist: 0.5 / SAMPLE_SECONDS };
    }

    const SPECTRAL_Z = 4.5;
    const SPECTRAL_RATIO = 2.5;

    function spectralMetrics(freqs, amps, index) {
        const low = Math.max(0, index - 25);
        const high = Math.min(amps.length, index + 26);
        const logValues = [];
        const linearValues = [];
        for (let i = low; i < high; i++) {
            if (Math.abs(i - index) < 3) continue;
            const value = amps[i];
            if (!(value > 0)) continue;
            logValues.push(Math.log10(value + 1e-12));
            linearValues.push(value);
        }
        if (logValues.length < 8) return { z: 0, ratio: 0 };
        const center = median(logValues);
        const sigma = Math.max(1.4826 * median(logValues.map(value => Math.abs(value - center))), 1e-6);
        return {
            z: (Math.log10(amps[index] + 1e-12) - center) / sigma,
            ratio: amps[index] / Math.max(median(linearValues), 1e-12)
        };
    }

    function dominantPeaks(freqs, amps, count) {
        const peaks = [];
        for (let i = 2; i < amps.length - 2; i++) {
            const value = amps[i];
            if (value > amps[i - 1] && value >= amps[i + 1] && value > 0) {
                const metrics = spectralMetrics(freqs, amps, i);
                peaks.push({ frequency: freqs[i], amplitude: value, z: metrics.z, ratio: metrics.ratio });
            }
        }
        peaks.sort((a, b) => b.amplitude - a.amplitude);
        const selected = [];
        for (const peak of peaks) {
            if (selected.some(existing => Math.abs(existing.frequency - peak.frequency) < 2 * (freqs[1] - freqs[0]))) continue;
            selected.push(peak);
            if (selected.length >= count) break;
        }
        return selected;
    }

    function significantPeaks(freqs, amps) {
        const peaks = [];
        for (let i = 2; i < amps.length - 2; i++) {
            const value = amps[i];
            if (!(value > amps[i - 1] && value >= amps[i + 1] && value > 0)) continue;
            const metrics = spectralMetrics(freqs, amps, i);
            if (metrics.z >= SPECTRAL_Z && metrics.ratio >= SPECTRAL_RATIO) {
                peaks.push({ frequency: freqs[i], amplitude: value, z: metrics.z, ratio: metrics.ratio });
            }
        }
        peaks.sort((a, b) => b.z - a.z);
        return peaks.slice(0, 8);
    }

    function formatFrequency(value) {
        if (!Number.isFinite(value)) return '—';
        const mHz = value * 1e3;
        return mHz.toFixed(mHz < 0.1 ? 4 : 2) + ' mHz';
    }

    function formatPeriod(value) {
        if (!Number.isFinite(value) || value <= 0) return '—';
        const seconds = 1 / value;
        if (seconds < 3600) return (seconds / 60).toFixed(1) + ' min';
        if (seconds < 48 * 3600) return (seconds / 3600).toFixed(1) + ' h';
        return (seconds / 86400).toFixed(1) + ' d';
    }

    function formatAmplitude(value, unit) {
        if (!Number.isFinite(value)) return '—';
        return unit === 'm/s²' ? value.toFixed(4) + ' ' + unit : value.toFixed(3) + ' ' + unit;
    }

    function setStatus(text) {
        const element = document.getElementById('frequencyStatus');
        if (element) element.textContent = text;
    }

    function buildWrappers() {
        const grid = document.getElementById('frequencyCharts');
        if (!grid) return;
        grid.innerHTML = '';
        SERIES.forEach(cfg => {
            const wrapper = document.createElement('div');
            wrapper.className = 'chart-wrapper frequency-chart';
            wrapper.dataset.chartId = cfg.id;
            wrapper.title = 'Clic para ampliar el espectro';
            wrapper.addEventListener('click', () => openChartModal(cfg.id, cfg.label + ' · amplitud espectral'), { passive: true });
            const label = document.createElement('div');
            label.className = 'chart-label';
            label.textContent = cfg.label + ' · espectro';
            wrapper.appendChild(label);
            const canvas = document.createElement('canvas');
            canvas.id = 'freq-' + cfg.id;
            canvas.width = 500;
            canvas.height = 220;
            wrapper.appendChild(canvas);
            const hint = document.createElement('span');
            hint.className = 'expand-hint';
            hint.textContent = '🔍 Ampliar';
            wrapper.appendChild(hint);
            grid.appendChild(wrapper);
        });
    }

    function renderChart(cfg, spectrumResult) {
        const canvas = document.getElementById('freq-' + cfg.id);
        if (!canvas) return;
        const points = spectrumResult.freqs.map((frequency, index) => ({
            x: frequency,
            y: spectrumResult.amps[index]
        }));
        const options = {
            responsive: true,
            maintainAspectRatio: true,
            aspectRatio: 2.1,
            animation: { duration: 150 },
            parsing: false,
            interaction: { mode: 'nearest', intersect: false },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        title: items => {
                            if (!items || !items[0]) return '';
                            const frequency = items[0].parsed.x;
                            return 'Frecuencia: ' + formatFrequency(frequency) + ' · Periodo: ' + formatPeriod(frequency);
                        },
                        label: ctx => ctx.dataset.label + ': ' + formatAmplitude(ctx.parsed.y, cfg.unit)
                    }
                }
            },
            scales: {
                x: {
                    type: 'logarithmic',
                    min: spectrumResult.df,
                    max: spectrumResult.nyquist,
                    title: { display: true, text: 'Frecuencia (mHz, escala logarítmica)', color: AXIS_COLOR, font: { size: 11, weight: 'bold' } },
                    ticks: {
                        color: AXIS_COLOR,
                        font: { size: 10 },
                        maxTicksLimit: 6,
                        callback: value => formatFrequency(value)
                    },
                    grid: { color: GRID_COLOR }
                },
                y: {
                    beginAtZero: true,
                    title: { display: true, text: 'Amplitud (' + cfg.unit + ')', color: AXIS_COLOR, font: { size: 11, weight: 'bold' } },
                    ticks: {
                        color: AXIS_COLOR,
                        font: { size: 10 },
                        callback: value => Number(value).toFixed(cfg.unit === 'm/s²' ? 4 : 2)
                    },
                    grid: { color: GRID_COLOR }
                }
            }
        };
        if (chartInstances[cfg.id]) {
            chartInstances[cfg.id].data.datasets[0].data = points;
            chartInstances[cfg.id].options.scales.x.min = spectrumResult.df;
            chartInstances[cfg.id].options.scales.x.max = spectrumResult.nyquist;
            chartInstances[cfg.id].update('none');
            return;
        }
        chartInstances[cfg.id] = new Chart(canvas.getContext('2d'), {
            type: 'line',
            data: {
                datasets: [{
                    label: cfg.label,
                    data: points,
                    borderColor: cfg.color,
                    backgroundColor: cfg.color + '22',
                    borderWidth: 1.8,
                    pointRadius: 0,
                    pointHoverRadius: 3,
                    fill: false,
                    tension: 0.15,
                    spanGaps: false
                }]
            },
            options: options
        });
    }

    function renderTable(results) {
        const container = document.getElementById('frequencyTable');
        if (!container) return;
        container.innerHTML = '';
        const table = document.createElement('table');
        table.className = 'frequency-table';
        const head = document.createElement('thead');
        const headRow = document.createElement('tr');
        ['Variable', 'Frecuencia', 'Periodo', 'Amplitud', 'z', 'Prominencia'].forEach(text => {
            const th = document.createElement('th');
            th.textContent = text;
            headRow.appendChild(th);
        });
        head.appendChild(headRow);
        table.appendChild(head);

        const body = document.createElement('tbody');
        results.forEach(result => {
            const peaks = result.peaks;
            if (!peaks.length) {
                const row = document.createElement('tr');
                const cell = document.createElement('td');
                cell.colSpan = 6;
                cell.textContent = result.cfg.label + ': sin picos espectrales';
                row.appendChild(cell);
                body.appendChild(row);
                return;
            }
            peaks.forEach((peak, index) => {
                const row = document.createElement('tr');
                if (index === 0) {
                    const variable = document.createElement('td');
                    variable.rowSpan = peaks.length;
                    variable.textContent = result.cfg.label;
                    variable.className = 'frequency-variable';
                    row.appendChild(variable);
                }
                const frequency = document.createElement('td');
                frequency.textContent = formatFrequency(peak.frequency);
                const period = document.createElement('td');
                period.textContent = formatPeriod(peak.frequency);
                const amplitude = document.createElement('td');
                amplitude.textContent = formatAmplitude(peak.amplitude, result.cfg.unit);
                const z = document.createElement('td');
                z.textContent = Number.isFinite(peak.z) ? peak.z.toFixed(2) : '—';
                const ratio = document.createElement('td');
                ratio.textContent = Number.isFinite(peak.ratio) ? peak.ratio.toFixed(2) + '×' : '—';
                row.appendChild(frequency);
                row.appendChild(period);
                row.appendChild(amplitude);
                row.appendChild(z);
                row.appendChild(ratio);
                body.appendChild(row);
            });
        });
        table.appendChild(body);
        container.appendChild(table);
    }

    function renderAlerts(results) {
        const container = document.getElementById('frequencyAlertsList');
        if (!container) return;
        container.innerHTML = '';
        const alerts = [];
        results.forEach(result => {
            significantPeaks(result.spectrum.freqs, result.spectrum.amps).forEach(peak => {
                alerts.push({
                    label: result.cfg.label,
                    unit: result.cfg.unit,
                    frequency: peak.frequency,
                    amplitude: peak.amplitude,
                    z: peak.z,
                    ratio: peak.ratio
                });
            });
        });
        alerts.sort((a, b) => b.z - a.z);

        if (!alerts.length) {
            const empty = document.createElement('p');
            empty.className = 'frequency-empty';
            empty.textContent = 'Sin avisos espectrales en la ventana analizada.';
            container.appendChild(empty);
            return;
        }

        const summary = document.createElement('p');
        summary.className = 'frequency-note';
        summary.textContent = (alerts.length === 1
            ? '1 pico espectral por encima del umbral local'
            : alerts.length + ' picos espectrales por encima del umbral local') +
            ' (|z| ≥ ' + SPECTRAL_Z + ' y prominencia ≥ ' + SPECTRAL_RATIO +
            '×). Es una alerta descriptiva, no una predicción.';
        container.appendChild(summary);

        alerts.slice(0, 8).forEach(alert => {
            const item = document.createElement('div');
            item.className = 'frequency-alert';
            const badge = document.createElement('span');
            badge.className = 'frequency-alert-badge';
            badge.textContent = '⚠️ Aviso espectral';
            const title = document.createElement('strong');
            title.textContent = alert.label;
            const detail = document.createElement('span');
            detail.textContent = formatFrequency(alert.frequency) + ' · ' + formatPeriod(alert.frequency) +
                ' · ' + formatAmplitude(alert.amplitude, alert.unit) +
                ' · z=' + alert.z.toFixed(2) + ' · ' + alert.ratio.toFixed(2) + '×';
            item.appendChild(badge);
            item.appendChild(title);
            item.appendChild(detail);
            container.appendChild(item);
        });
    }

    function renderMeta(info) {
        const container = document.getElementById('frequencyMeta');
        if (!container) return;
        container.innerHTML = '';
        const stats = [
            ['Muestras FFT', String(info.n)],
            ['Intervalo', (info.sampleSeconds / 60).toFixed(0) + ' min'],
            ['Resolución', (info.df * 1e3).toFixed(4) + ' mHz'],
            ['Nyquist', (info.nyquist * 1e3).toFixed(2) + ' mHz'],
            ['Ventana', info.windowText],
            ['Cobertura', (info.coverage * 100).toFixed(0) + '%']
        ];
        stats.forEach(pair => {
            const stat = document.createElement('div');
            stat.className = 'frequency-stat';
            const label = document.createElement('span');
            label.textContent = pair[0];
            const value = document.createElement('strong');
            value.textContent = pair[1];
            stat.appendChild(label);
            stat.appendChild(value);
            container.appendChild(stat);
        });
    }

    function buildSeriesData(feeds1, feeds2) {
        const samples = sample => (feeds2 || [])
            .map(feed => parseFloat(feed[sample]))
            .filter(value => Number.isFinite(value));
        const x = samples('field1');
        const y = samples('field2');
        const z = samples('field3');
        const offsets = Object.assign({}, ACCEL_ZERO_DEFAULT);
        if (x.length) offsets.x = median(x);
        if (y.length) offsets.y = median(y);
        if (z.length) offsets.z = median(z);
        const calibrated2 = calibrate(feeds2, offsets);

        const series = [];
        SERIES.forEach(cfg => {
            const feeds = cfg.channel === 2 ? calibrated2 : feeds1;
            const raw = toRaw(feeds, cfg.field);
            if (raw.length) series.push({ cfg: cfg, raw: raw });
        });
        return series;
    }

    async function update() {
        try {
            setStatus('Cargando espectros…');
            const [data1, data2] = await Promise.all([
                fetchJSON('https://api.thingspeak.com/channels/' + CHANNEL1 + '/feeds.json?api_key=' + KEY1 + '&results=8000'),
                fetchJSON('https://api.thingspeak.com/channels/' + CHANNEL2 + '/feeds.json?api_key=' + KEY2 + '&results=8000')
            ]);
            const feeds1 = data1.feeds || [];
            const feeds2 = data2.feeds || [];
            const series = buildSeriesData(feeds1, feeds2);
            if (!series.length) throw new Error('sin muestras válidas');

            let endMs = Infinity;
            series.forEach(item => {
                endMs = Math.min(endMs, item.raw[item.raw.length - 1][0]);
            });
            const startMs = endMs - (FFT_SIZE - 1) * SAMPLE_SECONDS * 1000;
            if (!Number.isFinite(startMs)) throw new Error('ventana inválida');

            const results = [];
            let coverageSum = 0;
            series.forEach(item => {
                const resampled = resample(item.raw, startMs, endMs, FFT_SIZE);
                if (!resampled) return;
                coverageSum += resampled.coverage;
                const spec = spectrum(resampled.values);
                const peaks = dominantPeaks(spec.freqs, spec.amps, 3);
                results.push({ cfg: item.cfg, peaks: peaks, spectrum: spec });
                renderChart(item.cfg, spec);
            });

            if (!results.length) throw new Error('no se pudo calcular el espectro');
            renderTable(results);
            renderAlerts(results);
            renderMeta({
                n: FFT_SIZE,
                sampleSeconds: SAMPLE_SECONDS,
                df: results[0].spectrum.df,
                nyquist: results[0].spectrum.nyquist,
                coverage: coverageSum / results.length,
                windowText: new Date(startMs).toISOString().slice(0, 16).replace('T', ' ') + ' → ' + new Date(endMs).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
            });
            setStatus('Actualizado: ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
        } catch (error) {
            setStatus('No se pudieron calcular los espectros: ' + error.message);
            const table = document.getElementById('frequencyTable');
            if (table) table.innerHTML = '<p class="frequency-empty">No se pudieron calcular los espectros.</p>';
        }
    }

    function closeChartModal() {
        const modal = document.getElementById('chartModal');
        const canvas = document.getElementById('modalCanvas');
        if (canvas && canvas._chart) {
            canvas._chart.destroy();
            canvas._chart = null;
        }
        if (modal) modal.classList.remove('active');
        document.body.style.overflow = '';
    }

    function openChartModal(chartId, title) {
        const source = chartInstances[chartId];
        if (!source) return;
        const modal = document.getElementById('chartModal');
        const modalTitle = document.getElementById('modalTitle');
        const modalCanvas = document.getElementById('modalCanvas');
        if (!modal || !modalTitle || !modalCanvas) return;
        if (modalCanvas._chart) {
            modalCanvas._chart.destroy();
            modalCanvas._chart = null;
        }
        modalTitle.textContent = title;
        modalCanvas._chart = new Chart(modalCanvas.getContext('2d'), {
            type: source.config.type,
            data: JSON.parse(JSON.stringify(source.data)),
            options: {
                responsive: true,
                maintainAspectRatio: true,
                animation: { duration: 0 },
                parsing: source.options.parsing,
                interaction: source.options.interaction,
                plugins: {
                    legend: { display: false },
                    tooltip: source.options.plugins ? source.options.plugins.tooltip : undefined
                },
                scales: source.options.scales
            }
        });
        modal.classList.add('active');
        document.body.style.overflow = 'hidden';
    }

    function init() {
        buildWrappers();
        update();
        setInterval(update, 300000);

        const closeButton = document.getElementById('modalCloseBtn');
        const modal = document.getElementById('chartModal');
        if (closeButton) closeButton.addEventListener('click', event => {
            event.stopPropagation();
            closeChartModal();
        });
        if (modal) modal.addEventListener('click', event => {
            if (event.target === modal) closeChartModal();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') closeChartModal();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
