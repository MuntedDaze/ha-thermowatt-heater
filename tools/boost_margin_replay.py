"""Compare solar-boost policies on the decisions the live controller recorded.

Offline and deterministic: no Home Assistant, vendor or broker access. Requires
requirements-dev.txt. The controller records, for each decision, the local time,
state, bottom-probe temperature and measured grid import. The EMHASS forecast of
that moment is NOT recorded, so each decision is replayed against explicit
forecast scenarios instead of an invented history, and the minutes of sustained
export before each event are an input (taken from the recorded event log).

Policies compared (``PolicySettings.forecast_doubt``):

* veto      established: a forecast that doubts the sun rejects the boost on value
* persist30 opt-in D-08: the measured surplus must instead be sustained for 30 min
* advisory  opt-in D-08: forecast ignored once the measured surplus qualified (10 min)

    python tools/boost_margin_replay.py            # markdown table
    python tools/boost_margin_replay.py --json     # machine readable
"""

import argparse
from dataclasses import replace
from datetime import datetime
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))

from test_shadow_model import m  # noqa: E402
from test_simple_policy import MIN, TARIFFS, fc, sp  # noqa: E402

START_KW = 3.3  # the solar start threshold when these studies were made (3.0 since 0.20.0)

# Recorded decisions, 1 December 2026, Hobart/AEDT, from the Thermann controller diagnostic event
# log. Export broke between episodes (12:35:55 -0.0 kW; 12:48:20 -2.991 kW; 13:30:03 unqualified;
# 13:52:30 -2.317 kW; 14:30:03 -2.025 kW), so actual continuous >=3.3 kW durations before each
# recorded decision were ~10-15 min (not 21-60 min). The final row is an explicit hypothetical
# continuous-sun scenario to show when persist 30 min does start.
# (label, local time, bottom probe C, measured grid import kW, minutes sustained, recorded reason)
RECORDED = [
    ("12:35 (recorded)", "12:35", 58.0, -4.252, 10, "boost_value_below_switching_margin"),
    ("12:46 (recorded)", "12:46", 58.0, -3.830, 10, "boost_value_below_switching_margin"),
    ("13:47 (recorded)", "13:47", 56.0, -4.609, 15, "boost_value_below_switching_margin"),
    ("14:59 (recorded)", "14:59", 54.0, -3.696, 25, "boost_cannot_finish_before_peak"),
    ("13:47 (hypothetical 30 min)", "13:47", 56.0, -4.609, 30, "hypothetical_steady_sun"),
]

POLICIES = {
    "veto (established)": sp.PolicySettings(peak_start_kw=START_KW),
    "persist 30 min": sp.PolicySettings(forecast_doubt="persist", peak_start_kw=START_KW),
    "advisory (10 min)": replace(
        sp.PolicySettings(peak_start_kw=START_KW),
        forecast_doubt="persist",
        qualify_doubtful=sp.PolicySettings().qualify,
    ),
}

# Forecast surplus (kW export after household load) beyond the measured span.
FORECASTS = {
    "none": None,
    "0 kW": 0.0,
    "1.5 kW": 1.5,
    "4 kW": 4.0,
}


def local(hhmm: str) -> datetime:
    hour, minute = map(int, hhmm.split(":"))
    return datetime(2026, 12, 1, hour, minute, tzinfo=m.HOBART).astimezone(m.UTC)


def decide(settings, hhmm, reading, grid_kw, minutes, forecast_kw):
    now = local(hhmm)
    policy = sp.SimplePolicy(settings, TARIFFS)
    for i in range(minutes + 1):
        policy.add_meter(now - (minutes - i) * MIN, grid_kw, heater_kw=0.0)
    forecast = () if forecast_kw is None else fc(now, 6, forecast_kw)
    snapshot = sp.Snapshot(
        now,
        sp.NORMAL,
        reading,
        now - 5 * MIN,
        heater_meter_valid=True,
        forecast=forecast,
        measured_element_kw=None,
    )
    d = policy.decide(snapshot)
    return "BOOST" if d.state == sp.STORAGE else d.plan.get("boost_reason")


def run():
    rows = []
    for label, hhmm, bottom, grid, minutes, recorded in RECORDED:
        for fname, fkw in FORECASTS.items():
            row = {
                "event": label,
                "export_kw": -grid,
                "sustained_min": minutes,
                "recorded": recorded,
                "forecast": fname,
            }
            for pname, settings in POLICIES.items():
                row[pname] = decide(settings, hhmm, bottom, grid, minutes, fkw)
            rows.append(row)
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    rows = run()
    if args.json:
        print(json.dumps(rows, indent=2))
        return
    names = list(POLICIES)
    print(
        "| Event (1 Dec) | Export kW | Sustained | Recorded | Forecast | "
        + " | ".join(names)
        + " |"
    )
    print("|---|---|---|---|---|" + "---|" * len(names))
    for r in rows:
        print(
            f"| {r['event']} | {r['export_kw']:.1f} | {r['sustained_min']} min | {r['recorded']} | "
            f"{r['forecast']} | " + " | ".join(str(r[n]) for n in names) + " |"
        )


if __name__ == "__main__":
    main()
