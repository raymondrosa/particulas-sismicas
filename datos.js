(function () {
    'use strict';

    const CHANNEL1 = 2439912;
    const KEY1 = 'BCX6UVTLQZ7VMK4F';
    const CHANNEL2 = 2972050;
    const KEY2 = '8LMMRSTHHX26Z4MI';
    const GRAVITY_PR = 9.78;
    const ACCEL_ZERO_DEFAULT = { x: 0.12, y: -1.88, z: 9.14 };

    const DATA_ELEMENTS = {
        realParticles: 'realParticles',
        imaginaryParticles: 'imaginaryParticles',
        molecularPhysics: 'molecularPhysics',
        xCoord: 'x',
        yCoord: 'y',
        zCoord: 'z',
        angle: 'angle',
        accelX: 'accelX',
        accelY: 'accelY',
        accelZ: 'accelZ',
        accelResult: 'accelResult'
    };

    const UTC_DATETIME = new Intl.DateTimeFormat('es-PR', {
        dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC', hour12: false
    });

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

    function setStatus(text) {
        const element = document.getElementById('datosStatus');
        if (element) element.textContent = text;
    }

    function updateLiveData(latestFeed1, latestFeed2) {
        const map1 = {
            realParticles: 'field1',
            imaginaryParticles: 'field2',
            molecularPhysics: 'field3',
            xCoord: 'field4',
            yCoord: 'field5',
            zCoord: 'field6',
            angle: 'field7'
        };
        const map2 = {
            accelX: '_ax',
            accelY: '_ay',
            accelZ: '_az',
            accelResult: '_ares'
        };

        Object.keys(map1).forEach(key => {
            const feed = latestFeed1;
            const el = document.getElementById(DATA_ELEMENTS[key]);
            if (!el) return;
            const raw = feed && feed[map1[key]];
            const value = raw !== undefined && raw !== null && raw !== '' ? raw : 'En Reposo';
            const label = el.textContent.split(':')[0];
            el.textContent = `${label}: ${value}`;
        });

        Object.keys(map2).forEach(key => {
            const feed = latestFeed2;
            const el = document.getElementById(DATA_ELEMENTS[key]);
            if (!el) return;
            const numeric = feed && feed[map2[key]] !== undefined && feed[map2[key]] !== null && feed[map2[key]] !== ''
                ? Number(feed[map2[key]]) : NaN;
            const label = el.textContent.split(':')[0];
            el.textContent = `${label}: ${Number.isFinite(numeric) ? numeric.toFixed(4) + ' m/s²' : 'En Reposo'}`;
        });
    }

    async function updateUSGS() {
        try {
            const end = new Date();
            const start = new Date(end);
            start.setUTCHours(0, 0, 0, 0);
            start.setUTCDate(start.getUTCDate() - 10);
            const url = 'https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&minmagnitude=6&orderby=time'
                + '&starttime=' + encodeURIComponent(start.toISOString())
                + '&endtime=' + encodeURIComponent(end.toISOString());
            const data = await fetchJSON(url);
            const element = document.getElementById('earthquakeCount');
            if (element) {
                const label = element.textContent.split(':')[0];
                element.textContent = `${label}: ${(data.features || []).length}`;
            }
        } catch (error) {
            const element = document.getElementById('earthquakeCount');
            if (element) element.textContent = '🌍 Sismos M≥6: ⚠️';
        }
    }

    async function update() {
        try {
            const [data1, data2] = await Promise.all([
                fetchJSON('https://api.thingspeak.com/channels/' + CHANNEL1 + '/feeds.json?api_key=' + KEY1 + '&results=8000'),
                fetchJSON('https://api.thingspeak.com/channels/' + CHANNEL2 + '/feeds.json?api_key=' + KEY2 + '&results=8000')
            ]);
            const feeds1 = data1.feeds || [];
            const feeds2 = data2.feeds || [];
            const x = feeds2.map(feed => parseFloat(feed.field1)).filter(Number.isFinite);
            const y = feeds2.map(feed => parseFloat(feed.field2)).filter(Number.isFinite);
            const z = feeds2.map(feed => parseFloat(feed.field3)).filter(Number.isFinite);
            const offsets = Object.assign({}, ACCEL_ZERO_DEFAULT);
            if (x.length) offsets.x = median(x);
            if (y.length) offsets.y = median(y);
            if (z.length) offsets.z = median(z);
            const calibrated2 = calibrate(feeds2, offsets);
            updateLiveData(feeds1[feeds1.length - 1], calibrated2[calibrated2.length - 1]);
            setStatus('Datos actualizados: ' + UTC_DATETIME.format(new Date()) + ' UTC');
        } catch (error) {
            setStatus('No se pudieron cargar los datos: ' + error.message);
        }
    }

    function init() {
        update();
        updateUSGS();
        setInterval(update, 20000);
        setInterval(updateUSGS, 300000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
