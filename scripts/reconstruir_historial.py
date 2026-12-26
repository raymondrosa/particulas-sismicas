#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Reconstrucción retrospectiva del historial de avisos.

Escanea los últimos días de datos del sensor con las mismas reglas del
generador y añade eventos confirmados que no estén en alertas.json.
No borra eventos existentes; conserva la secuencia y evita duplicados.
"""

import argparse
import json
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
ALERTAS_PATH = BASE_DIR / "alertas.json"
RAW_URL = "https://raw.githubusercontent.com/raymondrosa/particulas-sismicas/main/alertas.json"

sys.path.insert(0, str(Path(__file__).resolve().parent))
import actualizar_alertas as aa  # noqa: E402


def load_source_events():
    if ALERTAS_PATH.exists():
        try:
            data = json.loads(ALERTAS_PATH.read_text(encoding="utf-8"))
            return data, "local"
        except (OSError, ValueError):
            pass
    with urllib.request.urlopen(RAW_URL + "?t=" + str(int(datetime.now().timestamp())), timeout=30) as response:
        data = json.loads(response.read().decode("utf-8"))
    return data, "raw"


def build_time_event(level, items, event_time, direction, groups):
    return {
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
        "reconstructed": True,
    }


def main():
    parser = argparse.ArgumentParser(description="Reconstrucción retrospectiva de avisos")
    parser.add_argument("--days", type=float, default=10.0, help="días hacia atrás a revisar")
    parser.add_argument("--step", type=int, default=10, help="paso en minutos")
    args = parser.parse_args()

    try:
        feeds = {
            "ch1": aa.fetch_feeds(*aa.CHANNELS["ch1"]),
            "ch2": aa.fetch_feeds(*aa.CHANNELS["ch2"]),
        }
    except Exception as error:  # noqa: BLE001
        print(f"ERROR: no se pudieron leer los sensores: {error}", file=sys.stderr)
        return 1

    data, source = load_source_events()
    events = [event for event in data.get("events", []) if not aa.event_is_molecular_only(event)]
    print(f"Historial base: {len(events)} evento(s) ({source})")

    timestamps = []
    for feed in feeds["ch1"]:
        t = aa.parse_time(feed.get("created_at", ""))
        if t is not None:
            timestamps.append(t)
    if not timestamps:
        print("ERROR: sin datos de ch1", file=sys.stderr)
        return 1

    end = max(timestamps)
    start = end - timedelta(days=args.days)
    existing = [aa.parse_time(event.get("timestamp", "")) for event in events]
    existing = [t for t in existing if t is not None]
    if existing:
        start = max(start, max(existing))

    # Redondear el inicio al siguiente múltiplo del paso
    step = timedelta(minutes=args.step)
    remainder = int(start.timestamp()) % int(step.total_seconds())
    if remainder:
        start += timedelta(seconds=int(step.total_seconds()) - remainder)

    added = []
    cursor = start
    changed = False
    while cursor <= end:
        ch1 = [feed for feed in feeds["ch1"] if (aa.parse_time(feed.get("created_at", "")) or datetime.min.replace(tzinfo=timezone.utc)) <= cursor]
        ch2 = [feed for feed in feeds["ch2"] if (aa.parse_time(feed.get("created_at", "")) or datetime.min.replace(tzinfo=timezone.utc)) <= cursor]
        result = aa.analyze({"ch1": ch1, "ch2": ch2})
        level = result["level"]
        if level in ("alerta", "pico"):
            items = result["strong"] if level == "alerta" else result["spikes"]
            direction = aa.direction_of(items)
            groups = sorted({item["group"] for item in items})
            event_time = cursor
            if level == "pico":
                spike_times = [aa.parse_time(item.get("timestamp", "")) for item in items]
                spike_times = [t for t in spike_times if t is not None]
                if spike_times:
                    event_time = max(spike_times)
            if not aa.already_recorded(events, level, direction, groups, event_time):
                event = build_time_event(level, items, event_time, direction, groups)
                if any(existing_event.get("id") == event["id"] for existing_event in events):
                    event["id"] += "-reconstruido"
                events.append(event)
                added.append(event)
                changed = True
                print(f"  + {event['timestamp']} {level} {direction} {','.join(groups)}")
        cursor += step

    if changed:
        events.sort(
            key=lambda event: aa.parse_time(event.get("timestamp", "")) or datetime.min.replace(tzinfo=timezone.utc),
            reverse=True,
        )
        events = events[:aa.MAX_EVENTS]
        payload = {
            "version": 1,
            "updated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "events": events,
        }
        ALERTAS_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Reconstrucción terminada: {len(added)} evento(s) añadido(s), {len(events)} en total.")
        print(f"Escrito: {ALERTAS_PATH}")
    else:
        print("Sin eventos nuevos que reconstruir.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
