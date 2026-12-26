#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Actualiza alertas.json con los avisos detectados por el observatorio.

Se ejecuta desde GitHub Actions cada 10 minutos. No usa Facebook ni ningún
token: solo lee los canales públicos de ThingSpeak y escribe un archivo JSON
que la página muestra como historial.

Niveles que se registran:
  - alerta: variación sostenida coincidente en al menos 2 familias.
  - pico:   pico aislado (al alza o a la baja) en una variable esencial.

Los picos usan el mismo criterio en ambos sentidos: |z| >= 10 y un cambio
mínimo respecto a la línea base.
"""

import json
import math
import os
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

BASE_DIR = Path(__file__).resolve().parent.parent
ALERTAS_PATH = BASE_DIR / "alertas.json"
PICOS_PATH = BASE_DIR / "picos_visuales.json"

CHANNELS = {
    "ch1": (2439912, "BCX6UVTLQZ7VMK4F"),
    "ch2": (2972050, "8LMMRSTHHX26Z4MI"),
}

SERIES = [
    ("ch1", "field1", "Partículas reales", "u", "particulas", 15.0, 20.0),
    ("ch1", "field2", "Partículas imaginarias", "u", "particulas", 5.0, 20.0),
    ("ch2", "_ax", "Aceleración X", "m/s²", "aceleracion", 0.05, 0.15),
    ("ch2", "_ay", "Aceleración Y", "m/s²", "aceleracion", 0.05, 0.15),
    ("ch2", "_az", "Aceleración Z", "m/s²", "aceleracion", 0.05, 0.15),
    ("ch2", "_ares", "Aceleración resultante (g_PR)", "m/s²", "aceleracion", 0.03, 0.10),
]
CORE_COUNT = len(SERIES)

RECENT_POINTS = 240
BASELINE_POINTS = 1200
MIN_BASELINE = 90
MIN_RECENT = 120
Z_WATCH = 4.5
Z_STRONG = 6.0
Z_SPIKE = 10.0
MAX_FEEDS = 8000
ACCEL_ZERO_DEFAULT = {"x": 0.12, "y": -1.88, "z": 9.14}  # referencia inicial del módulo
GRAVITY_PR = 9.78  # gravedad media en Puerto Rico (m/s²)

COOLDOWN_ALERTA = timedelta(hours=6)
COOLDOWN_PICO = timedelta(hours=2)
COOLDOWN_ESPECTRAL = timedelta(hours=12)
SCAN_HOURS = 6  # ventana de respaldo para cubrir retrasos del workflow
# (umbral z de pico, cambio relativo mínimo respecto a la línea base)
SPIKE_RULES = {
    "Partículas reales": (5.5, 0.10),
    "Partículas imaginarias": (4.5, 0.04),
}
SPIKE_CONFIRM_SAMPLES = 3   # revisar las últimas 3 muestras
SPIKE_CONFIRM_REQUIRED = 2  # exigir al menos 2 muestras con pico
MAX_EVENTS = 100


def median(values):
    if not values:
        return float("nan")
    ordered = sorted(values)
    n = len(ordered)
    return ordered[n // 2] if n % 2 else 0.5 * (ordered[n // 2 - 1] + ordered[n // 2])


def robust_sigma(values, center, floor):
    if not values:
        return floor
    mad = 1.4826 * median([abs(v - center) for v in values])
    return max(mad, abs(center) * 0.005, floor, 1e-9)


def spike_confirmed(values, center, sigma, min_delta, spike_z, sign, end_index=None):
    """Exige que un pico se repita en al menos 2 de las últimas 3 muestras."""
    if not values:
        return False
    if end_index is None:
        end_index = len(values) - 1
    start = max(0, end_index - SPIKE_CONFIRM_SAMPLES + 1)
    count = 0
    for value in values[start:end_index + 1]:
        change = value - center
        if sign > 0 and change < 0:
            continue
        if sign < 0 and change > 0:
            continue
        if abs(change) >= min_delta and abs(change) / sigma >= spike_z:
            count += 1
    return count >= SPIKE_CONFIRM_REQUIRED


def fetch_feeds(channel_id, api_key):
    url = (
        "https://api.thingspeak.com/channels/"
        + str(channel_id)
        + "/feeds.json?api_key="
        + urllib.parse.quote(str(api_key), safe="")
        + "&results="
        + str(MAX_FEEDS)
    )
    request = urllib.request.Request(url, headers={"User-Agent": "EESE-alertas/1.0"})
    with urllib.request.urlopen(request, timeout=45) as response:
        payload = json.load(response)
    return payload.get("feeds", [])


def analyze(feeds_by_channel):
    results = []
    recent_spikes = []
    single_spikes = []

    # Cero operacional vectorial del acelerómetro.
    raw_ch2 = feeds_by_channel.get("ch2", [])
    axes = {"x": [], "y": [], "z": []}
    for feed in raw_ch2:
        for key, field in (("x", "field1"), ("y", "field2"), ("z", "field3")):
            raw = feed.get(field)
            if raw is None or raw == "":
                continue
            try:
                axes[key].append(float(raw))
            except (TypeError, ValueError):
                continue
    offsets = {
        key: (median(values) if values else ACCEL_ZERO_DEFAULT[key])
        for key, values in axes.items()
    }

    calibrated = []
    for feed in raw_ch2:
        try:
            ax = float(feed["field1"])
            ay = float(feed["field2"])
            az = float(feed["field3"])
        except (KeyError, TypeError, ValueError):
            continue
        dx = ax - offsets["x"]
        dy = ay - offsets["y"]
        dz = az - offsets["z"]
        item = dict(feed)
        item["_ax"] = dx
        item["_ay"] = dy
        item["_az"] = dz
        item["_ares"] = math.sqrt(dx * dx + dy * dy + (dz + GRAVITY_PR) * (dz + GRAVITY_PR))
        calibrated.append(item)
    feeds_by_channel = dict(feeds_by_channel)
    feeds_by_channel["ch2"] = calibrated

    for channel, field, label, unit, group, min_sigma, min_delta in SERIES:
        pairs = []
        for feed in feeds_by_channel.get(channel, []):
            raw = feed.get(field)
            if raw is None or raw == "":
                continue
            try:
                pairs.append((float(raw), feed.get("created_at")))
            except (TypeError, ValueError):
                continue

        values = [pair[0] for pair in pairs]
        if len(values) < RECENT_POINTS + MIN_BASELINE:
            continue

        recent = values[-RECENT_POINTS:]
        baseline = values[-(RECENT_POINTS + BASELINE_POINTS):-RECENT_POINTS]
        if len(baseline) < MIN_BASELINE or len(recent) < MIN_RECENT:
            continue

        center = median(baseline)
        sigma = robust_sigma(baseline, center, min_sigma)
        recent_center = median(recent)
        delta = recent_center - center
        z_recent = delta / sigma
        z_last = (values[-1] - center) / sigma
        meaningful = abs(delta) >= min_delta
        spike_z, min_relative = SPIKE_RULES.get(label, (Z_SPIKE, 0.0))

        state = "normal"
        if meaningful and abs(z_recent) >= Z_STRONG:
            state = "strong"
        elif meaningful and abs(z_recent) >= Z_WATCH:
            state = "watch"
        else:
            last_change = abs(values[-1] - center)
            relative_ok = not min_relative or last_change >= abs(center) * min_relative
            last_sign = 1 if values[-1] >= center else -1
            if (last_change >= min_delta and relative_ok and abs(z_last) >= spike_z
                    and spike_confirmed(values, center, sigma, min_delta, spike_z, last_sign)):
                state = "spike"

        direction_value = (values[-1] - center) if state == "spike" else delta
        z_threshold = Z_STRONG if state == "strong" else (Z_WATCH if state == "watch" else (spike_z if state == "spike" else None))
        results.append(
            {
                "label": label,
                "unit": unit,
                "group": group,
                "state": state,
                "delta": delta,
                "z_recent": z_recent,
                "z_last": z_last,
                "baseline": center,
                "sigma": sigma,
                "min_delta": min_delta,
                "min_relative": min_relative,
                "z_threshold": z_threshold,
                "recent_median": recent_center,
                "last_value": values[-1],
                "direction": "up" if direction_value >= 0 else "down",
            }
        )

        # Revisar las últimas 6 horas (por tiempo, no por cantidad de puntos)
        # para no perder picos cuando GitHub retrasa el workflow.
        latest_time = parse_time(pairs[-1][1]) if pairs else None
        scan_start = latest_time - timedelta(hours=SCAN_HOURS) if latest_time else None
        for index, (value, created_at) in enumerate(pairs):
            timestamp = parse_time(created_at)
            if scan_start and timestamp and timestamp < scan_start:
                continue
            change = abs(value - center)
            relative_ok = not min_relative or change >= abs(center) * min_relative
            sign = 1 if value >= center else -1
            if (change >= min_delta and relative_ok and abs((value - center) / sigma) >= spike_z):
                candidate = {
                    "label": label,
                    "unit": unit,
                    "group": group,
                    "state": "spike",
                    "delta": value - center,
                    "z_recent": (value - center) / sigma,
                    "z_last": (value - center) / sigma,
                    "baseline": center,
                    "sigma": sigma,
                    "min_delta": min_delta,
                    "min_relative": min_relative,
                    "z_threshold": spike_z,
                    "recent_median": recent_center,
                    "last_value": value,
                    "direction": "up" if value >= center else "down",
                    "timestamp": created_at,
                }
                if spike_confirmed(values, center, sigma, min_delta, spike_z, sign, index):
                    recent_spikes.append(candidate)
                else:
                    single_spikes.append(candidate)

    strong = [r for r in results if r["state"] == "strong"]
    watch = [r for r in results if r["state"] == "watch"]
    active = [r for r in results if r["state"] != "normal"]
    strong_groups = sorted({r["group"] for r in strong})

    # Un pico por variable: el más extremo de la ventana.
    by_label = {}
    for spike in recent_spikes:
        current = by_label.get(spike["label"])
        if current is None:
            by_label[spike["label"]] = spike
            continue
        current_time = parse_time(current.get("timestamp", ""))
        spike_time = parse_time(spike.get("timestamp", ""))
        if spike_time and (current_time is None or spike_time > current_time):
            by_label[spike["label"]] = spike
        elif spike_time == current_time and abs(spike["z_last"]) > abs(current["z_last"]):
            by_label[spike["label"]] = spike
    spikes = sorted(by_label.values(), key=lambda item: abs(item["z_last"]), reverse=True)[:5]

    if len(results) < CORE_COUNT:
        level = "nodata"
    elif len(strong_groups) >= 2:
        level = "alerta"
    elif spikes:
        level = "pico"
    elif active:
        level = "vigilancia"
    else:
        level = "estable"

    return {
        "level": level,
        "available": len(results),
        "strong": strong,
        "watch": watch,
        "spikes": spikes,
        "signals": active,
        "strong_groups": strong_groups,
        "calibrated": feeds_by_channel,
        "single_spikes": single_spikes,
    }


def direction_of(items):
    directions = {item["direction"] for item in items}
    if directions == {"down"}:
        return "down"
    if directions == {"up"}:
        return "up"
    return "mixed"


def event_is_molecular_only(event):
    if event.get("level") == "espectral":
        return False
    groups = event.get("groups") or []
    variables = event.get("variables") or []
    groups_only = bool(groups) and all(group == "molecular" for group in groups)
    vars_only = not groups and bool(variables) and all(
        item.get("group") == "molecular" for item in variables if isinstance(item, dict)
    )
    return groups_only or vars_only


def load_events():
    if not ALERTAS_PATH.exists():
        return []
    try:
        data = json.loads(ALERTAS_PATH.read_text(encoding="utf-8"))
        events = data.get("events", []) if isinstance(data, dict) else []
        return [event for event in events if not event_is_molecular_only(event)]
    except (OSError, ValueError):
        return []


def parse_time(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, TypeError, ValueError):
        return None


def already_recorded(events, level, direction, groups, reference_time):
    cooldown = (COOLDOWN_ALERTA if level == "alerta"
                else COOLDOWN_ESPECTRAL if level == "espectral"
                else COOLDOWN_PICO)
    group_key = tuple(groups)
    for event in events:
        if event.get("level") != level:
            continue
        if tuple(event.get("groups") or []) != group_key:
            continue
        if event.get("direction") != direction:
            continue
        timestamp = parse_time(event.get("timestamp", ""))
        if timestamp and abs((reference_time - timestamp).total_seconds()) < cooldown.total_seconds():
            return True
    return False


# ===== ANÁLISIS ESPECTRAL (FFT) =====
FFT_SIZE = 4096
FFT_SAMPLE_SECONDS = 120
SPECTRAL_Z = 4.5
SPECTRAL_RATIO = 2.5
SPECTRAL_SERIES = [
    ("field1", "Partículas reales", "particulas", "u", "ch1"),
    ("field2", "Partículas imaginarias", "particulas", "u", "ch1"),
    ("field3", "Física molecular", "molecular", "u", "ch1"),
    ("field4", "Coord. x", "contexto", "u", "ch1"),
    ("field5", "Coord. y", "contexto", "u", "ch1"),
    ("field6", "Coord. z", "contexto", "u", "ch1"),
    ("field7", "Ángulo", "contexto", "°", "ch1"),
    ("_ax", "Aceleración X", "aceleracion", "m/s²", "ch2"),
    ("_ay", "Aceleración Y", "aceleracion", "m/s²", "ch2"),
    ("_az", "Aceleración Z", "aceleracion", "m/s²", "ch2"),
    ("_ares", "Aceleración resultante", "aceleracion", "m/s²", "ch2"),
]


def fft(values):
    """FFT iterativa (Cooley-Tukey) de una lista de complejos."""
    n = len(values)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            values[i], values[j] = values[j], values[i]
    length = 2
    while length <= n:
        angle = -2.0 * math.pi / length
        wlen = complex(math.cos(angle), math.sin(angle))
        for start in range(0, n, length):
            w = 1 + 0j
            for k in range(length // 2):
                even = start + k
                odd = even + length // 2
                u = values[even]
                v = values[odd] * w
                values[even] = u + v
                values[odd] = u - v
                w *= wlen
        length <<= 1
    return values


def spectral_values(values):
    """Elimina tendencia lineal, aplica Hann y devuelve frecuencias y amplitudes."""
    n = len(values)
    sum_x = sum(range(n))
    sum_y = sum(values)
    sum_xx = sum(i * i for i in range(n))
    sum_xy = sum(i * value for i, value in enumerate(values))
    denominator = n * sum_xx - sum_x * sum_x
    slope = (n * sum_xy - sum_x * sum_y) / denominator if denominator else 0.0
    intercept = (sum_y - slope * sum_x) / n
    window_sum = 0.0
    data = []
    for i, value in enumerate(values):
        window = 0.5 * (1.0 - math.cos(2.0 * math.pi * i / (n - 1)))
        data.append(complex((value - (intercept + slope * i)) * window, 0.0))
        window_sum += window
    fft(data)
    df = 1.0 / (n * FFT_SAMPLE_SECONDS)
    freqs = []
    amps = []
    for k in range(1, n // 2 + 1):
        freqs.append(k * df)
        amps.append(2.0 * abs(data[k]) / window_sum)
    return freqs, amps


def spectral_metrics(freqs, amps, index):
    low = max(0, index - 25)
    high = min(len(amps), index + 26)
    log_values = []
    linear_values = []
    for i in range(low, high):
        if abs(i - index) < 3:
            continue
        value = amps[i]
        if value <= 0:
            continue
        log_values.append(math.log10(value + 1e-12))
        linear_values.append(value)
    if len(log_values) < 8:
        return 0.0, 0.0
    center = median(log_values)
    sigma = max(1.4826 * median([abs(value - center) for value in log_values]), 1e-6)
    z = (math.log10(amps[index] + 1e-12) - center) / sigma
    ratio = amps[index] / max(median(linear_values), 1e-12)
    return z, ratio


def resample_series(raw, start_ms, end_ms, count):
    if not raw:
        return None
    values = []
    dt_ms = (end_ms - start_ms) / (count - 1)
    pointer = 0
    for i in range(count):
        target = start_ms + i * dt_ms
        while pointer < len(raw) - 1 and raw[pointer + 1][0] <= target:
            pointer += 1
        left = raw[pointer]
        right = raw[min(pointer + 1, len(raw) - 1)]
        if target <= left[0]:
            value = left[1]
        elif target >= right[0]:
            value = right[1]
        else:
            span = right[0] - left[0]
            value = left[1] + (right[1] - left[1]) * ((target - left[0]) / span) if span > 0 else left[1]
        values.append(value)
    return values


def analyze_spectral(feeds_by_channel):
    series = []
    for field, label, group, unit, channel in SPECTRAL_SERIES:
        raw = []
        for feed in feeds_by_channel.get(channel, []):
            value = feed.get(field)
            created = feed.get("created_at")
            if value is None or value == "" or not created:
                continue
            timestamp = parse_time(created)
            if timestamp is None:
                continue
            try:
                raw.append((timestamp.timestamp(), float(value)))
            except (TypeError, ValueError):
                continue
        raw.sort(key=lambda item: item[0])
        if raw:
            series.append({"field": field, "label": label, "group": group, "unit": unit,
                           "channel": channel, "raw": raw})
    if not series:
        return {"peaks": [], "window": None}

    end_ms = min(item["raw"][-1][0] for item in series) * 1000.0
    start_ms = end_ms - (FFT_SIZE - 1) * FFT_SAMPLE_SECONDS * 1000.0
    peaks = []
    for item in series:
        values = resample_series(item["raw"], start_ms, end_ms, FFT_SIZE)
        if not values:
            continue
        freqs, amps = spectral_values(values)
        for i in range(2, len(amps) - 2):
            if not (amps[i] > amps[i - 1] and amps[i] >= amps[i + 1] and amps[i] > 0):
                continue
            z, ratio = spectral_metrics(freqs, amps, i)
            if z >= SPECTRAL_Z and ratio >= SPECTRAL_RATIO:
                peaks.append({
                    "label": item["label"],
                    "group": item["group"],
                    "unit": item["unit"],
                    "frequency": round(freqs[i], 10),
                    "period": round(1.0 / freqs[i], 2) if freqs[i] else None,
                    "amplitude": round(amps[i], 8),
                    "z": round(z, 2),
                    "ratio": round(ratio, 2),
                })
    peaks.sort(key=lambda item: item["z"], reverse=True)
    return {
        "peaks": peaks[:8],
        "window": {
            "start": datetime.fromtimestamp(start_ms / 1000.0, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
            "end": datetime.fromtimestamp(end_ms / 1000.0, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
            "samples": FFT_SIZE,
            "sample_seconds": FFT_SAMPLE_SECONDS,
        },
        "total_peaks": len(peaks),
    }


def update_single_peaks(single_spikes, now):
    """Guarda picos de una sola muestra en un archivo separado del historial."""
    if not single_spikes:
        return 0
    existing = []
    if PICOS_PATH.exists():
        try:
            payload = json.loads(PICOS_PATH.read_text(encoding="utf-8"))
            existing = payload.get("peaks", []) if isinstance(payload, dict) else []
        except (OSError, ValueError):
            existing = []
    seen = {(item.get("label"), item.get("timestamp")) for item in existing}
    added = 0
    for item in single_spikes:
        key = (item.get("label"), item.get("timestamp"))
        if key in seen:
            continue
        seen.add(key)
        existing.append({
            "timestamp": item.get("timestamp"),
            "label": item.get("label"),
            "group": item.get("group"),
            "unit": item.get("unit"),
            "value": round(item.get("last_value", 0.0), 4),
            "baseline": round(item.get("baseline", 0.0), 4),
            "delta": round(item.get("delta", 0.0), 4),
            "z": round(item.get("z_last", 0.0), 2),
            "relative": None if item.get("group") == "aceleracion" else
                round(abs(item.get("delta", 0.0)) / abs(item.get("baseline") or 1.0), 4),
            "direction": item.get("direction"),
        })
        added += 1
    if not added:
        return 0
    existing.sort(key=lambda item: parse_time(item.get("timestamp", "")) or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
    existing = existing[:300]
    payload = {
        "version": 1,
        "updated_at": now.isoformat().replace("+00:00", "Z"),
        "peaks": existing,
    }
    PICOS_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return added


def main():
    try:
        feeds = {
            "ch1": fetch_feeds(*CHANNELS["ch1"]),
            "ch2": fetch_feeds(*CHANNELS["ch2"]),
        }
    except Exception as error:  # noqa: BLE001
        print(f"ERROR: no se pudieron leer los sensores: {error}", file=sys.stderr)
        return 1

    result = analyze(feeds)
    print(
        f"Estado: {result['level']} | fuertes={len(result['strong'])} "
        f"| picos={len(result['spikes'])} | core={result['available']}/{CORE_COUNT}"
    )
    for item in result["signals"]:
        print(
            f"  - {item['label']}: Δ {item['delta']:+.3f} {item['unit']} "
            f"(z={item['z_recent']:.1f}) estado={item['state']} dirección={item['direction']}"
        )

    spectral = analyze_spectral(result.get("calibrated", feeds))
    print(f"Espectrales: {spectral.get('total_peaks', 0)} pico(s) significativo(s)")
    for peak in spectral.get("peaks", []):
        print(
            f"  - {peak['label']}: {peak['frequency'] * 1000:.4f} mHz "
            f"| z={peak['z']:.2f} | prominencia={peak['ratio']:.2f}x"
        )

    now = datetime.now(timezone.utc)
    events = load_events()
    added = []

    def sort_events():
        events.sort(
            key=lambda item: parse_time(item.get("timestamp", "")) or datetime.min.replace(tzinfo=timezone.utc),
            reverse=True,
        )

    # ===== Evento de anomalía temporal =====
    level = result["level"]
    if level in ("alerta", "pico"):
        items = result["strong"] if level == "alerta" else result["spikes"]
        cooldown = "6 horas" if level == "alerta" else "2 horas"
        direction = direction_of(items)
        groups = sorted({item["group"] for item in items})
        event_time = now
        if level == "pico":
            spike_times = [parse_time(item.get("timestamp", "")) for item in items]
            spike_times = [t for t in spike_times if t is not None]
            if spike_times:
                event_time = max(spike_times)
        if already_recorded(events, level, direction, groups, event_time):
            print(f"Evento {level} ya registrado en las últimas {cooldown}: no se duplica.")
        else:
            event = {
                "id": event_time.strftime("%Y%m%dT%H%M%SZ") + "-" + level,
                "timestamp": event_time.isoformat().replace("+00:00", "Z"),
                "level": level,
                "direction": direction,
                "groups": groups,
                "confirmed": True,
                "variables": [
                    {
                        "label": item["label"],
                        "state": item["state"],
                        "group": item["group"],
                        "unit": item["unit"],
                        "delta": round(item["delta"], 4),
                        "z": round(item["z_last"] if item["state"] == "spike" else item["z_recent"], 2),
                        "baseline": round(item.get("baseline", 0.0), 4),
                        "sigma": round(item.get("sigma", 0.0), 4),
                        "minDelta": round(item.get("min_delta", 0.0), 4),
                        "zThreshold": round(item.get("z_threshold") or 0.0, 2),
                        "recentMedian": round(item.get("recent_median", 0.0), 4),
                        "lastValue": round(item.get("last_value", 0.0), 4),
                        "relative": None if item["group"] == "aceleracion" else
                            round(abs(item.get("delta", 0.0)) / abs(item.get("baseline") or 1.0), 4),
                        "direction": item["direction"],
                    }
                    for item in items
                ],
            }
            events.insert(0, event)
            added.append(event)
    else:
        print("Sin alerta ni pico temporal.")

    # ===== Evento espectral =====
    peaks = spectral.get("peaks", [])
    if peaks:
        window = spectral.get("window") or {}
        groups = sorted({peak["group"] for peak in peaks})
        event_time = parse_time(window.get("end", "")) or now
        if already_recorded(events, "espectral", "spectral", groups, event_time):
            print("Evento espectral ya registrado en las últimas 12 horas: no se duplica.")
        else:
            event = {
                "id": event_time.strftime("%Y%m%dT%H%M%SZ") + "-espectral",
                "timestamp": event_time.isoformat().replace("+00:00", "Z"),
                "level": "espectral",
                "direction": "spectral",
                "groups": groups,
                "spectralPeaks": peaks,
                "window": window,
            }
            events.insert(0, event)
            added.append(event)
    else:
        print("Sin picos espectrales significativos.")

    single_added = update_single_peaks(result.get("single_spikes", []), now)
    if single_added:
        print(f"Picos de una muestra registrados en picos_visuales.json: {single_added}")

    if not added:
        print("Sin eventos principales nuevos: no se modifica alertas.json.")
        return 0

    sort_events()
    events = events[:MAX_EVENTS]
    payload = {
        "version": 1,
        "updated_at": now.isoformat().replace("+00:00", "Z"),
        "events": events,
    }
    ALERTAS_PATH.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    for event in added:
        print(f"Evento registrado: {event['level']} {event['direction']} en {', '.join(event['groups'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
