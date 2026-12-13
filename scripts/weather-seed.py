#!/usr/bin/env python3
"""Stáhne počasí po dnech pro revíry z Open-Meteo (open-meteo.com, data CC BY 4.0, bez klíče) a uloží ho do
config/weather/<revír>.json vedle konfigurace MO. Lokální build ho přibalí do ZIPu a úloha „weather“ ho po instalaci
naimportuje do databáze (dny, které už v databázi jsou, nepřepíše). Forecast API drží nejvýš 92 dní zpět.

    python scripts/weather-seed.py --from 2026-12-05 [--to 2026-12-13] [--config config/organization.json] [--revir id]

Bez --to = dnešek. Dny, které ještě neskončily, se v databázi označí jako neukončené a úloha je později stáhne znovu.
"""
import argparse
import datetime
import json
import os
import sys
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DAILY = ["temperature_2m_max", "temperature_2m_min", "wind_speed_10m_max", "wind_gusts_10m_max", "wind_direction_10m_dominant",
         "cloud_cover_mean", "weather_code", "precipitation_sum", "pressure_msl_mean", "sunrise", "sunset"]
KEYS = ["tempMax", "tempMin", "windKmh", "gustsKmh", "windDir", "cloudCover", "weatherCode", "precipitationMm", "pressureHpa", "sunrise", "sunset"]


def gps_of(revir):
    ok = lambda g: isinstance(g, dict) and isinstance(g.get("lat"), (int, float)) and isinstance(g.get("lon"), (int, float))
    if ok(revir.get("gps")):
        return revir["gps"]
    return next((s["gps"] for s in revir.get("subdistrictList", []) if ok(s.get("gps"))), None)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="Počasí revírů z Open-Meteo do config/weather/<revír>.json")
    parser.add_argument("--from", dest="date_from", required=True, help="první den (YYYY-MM-DD), např. začátek lovu")
    parser.add_argument("--to", dest="date_to", default=datetime.date.today().isoformat(), help="poslední den (výchozí dnes)")
    parser.add_argument("--config", default=os.path.join(ROOT, "config", "organization.json"))
    parser.add_argument("--revir", help="jen tento revír (id)")
    args = parser.parse_args()
    base = os.path.dirname(os.path.abspath(args.config))
    with open(args.config, encoding="utf8") as fh:
        org = json.load(fh)
    os.makedirs(os.path.join(base, "weather"), exist_ok=True)
    for entry in org.get("reviry", []):
        if isinstance(entry, str):
            with open(os.path.join(base, entry), encoding="utf8") as fh:
                revir = json.load(fh)
        else:
            revir = entry
        if args.revir and revir.get("id") != args.revir:
            continue
        gps = gps_of(revir)
        if not gps:
            print(f"{revir.get('id')}: bez GPS, přeskočeno")
            continue
        query = urllib.parse.urlencode({"latitude": gps["lat"], "longitude": gps["lon"], "daily": ",".join(DAILY), "timezone": "Europe/Prague",
                                        "start_date": args.date_from, "end_date": args.date_to})
        request = urllib.request.Request(f"https://api.open-meteo.com/v1/forecast?{query}", headers={"User-Agent": "Mistenka (rybarske mistenky)"})
        with urllib.request.urlopen(request, timeout=30) as response:
            daily = json.load(response).get("daily", {})
        days = []
        for i, date in enumerate(daily.get("time", [])):
            day = {"date": date}
            for key, name in zip(KEYS, DAILY):
                value = (daily.get(name) or [None] * (i + 1))[i]
                day[key] = value[11:16] if name in ("sunrise", "sunset") and isinstance(value, str) else value
            days.append(day)
        out = os.path.join(base, "weather", f"{revir['id']}.json")
        doc = {"revirId": revir["id"], "source": "open-meteo", "attribution": "Weather data by Open-Meteo.com (CC BY 4.0)",
               "gps": {"lat": gps["lat"], "lon": gps["lon"]}, "fetchedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"), "days": days}
        with open(out, "w", encoding="utf8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        print(f"{revir['id']}: {len(days)} dní ({args.date_from} – {args.date_to}) -> {os.path.relpath(out, ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
