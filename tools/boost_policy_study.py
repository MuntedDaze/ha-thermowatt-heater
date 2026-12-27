"""Synthetic multi-day study of the optional solar boost policy.

Offline and deterministic (no Home Assistant, vendor or broker). Requires requirements-dev.txt.
It runs the real ``SimplePolicy`` minute by minute against a 315 L tank with the Thermann Manual
thermostat, a 3 kW element, whole-house meter reports, a 30-minute forecast refresh, the rolling
24-hour command budget (optional starts stop at ``max_commands`` sent commands) and the 15-minute
command spacing. It is a test bench for policy rules, not a claim about the real tank or weather.

Variants compared:  veto (established) | persist 10/15/20/30 min | covered-aware forecast slots.
Day types: clear, clear-with-pessimistic-forecast (the 1 Dec case), patchy, clear-then-cloud
(the forecast is right), and clear with short cloud dips.

    python tools/boost_policy_study.py                 # markdown tables
    python tools/boost_policy_study.py --json out.json
"""

import argparse
from bisect import bisect_right
from dataclasses import replace
from datetime import timedelta
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))

from test_shadow_model import m  # noqa: E402
from test_simple_policy import MIN, MON, TARIFFS, at, cloudy, sp, sunny_summer  # noqa: E402

START_KW = 3.3  # the solar start threshold when these studies were made (3.0 since 0.20.0)

HOUSE_KW = 0.5
MAX_COMMANDS = 6  # the production default for optional starts
WITHDRAWALS = {"weekday_solar_boost_withdrawn", "peak_solar_withdrawn", "solar_opportunity_import"}


class Tank:
    """Thermann Manual thermostat: element on at target - hysteresis, off at the target."""

    def __init__(self, reading, state, s):
        self.t, self.state, self.element, self.s = reading, state, False, s

    def minute(self):
        target = {
            sp.OFF: None,
            sp.BASELINE: self.s.baseline_c,
            sp.NORMAL: self.s.normal_c,
            sp.STORAGE: self.s.storage_c,
        }[self.state]
        if target is None:
            self.element = False
        elif not self.element and self.t <= target - self.s.hysteresis_c:
            self.element = True
        elif self.element and self.t >= target:
            self.element = False
        if self.element:
            self.t += self.s.element_kw / 60 / self.s.kwh_per_c
        self.t -= 0.2 / 60


class CoveredAware(sp.SimplePolicy):
    """Variant: a forecast slot that does not exist keeps the measured surplus, not zero."""

    @staticmethod
    def surplus_profile(now, end, forecast, measured_kw):
        slots = sorted(forecast, key=lambda f: f.start)
        starts = [f.start for f in slots]
        out, at_ = [], now
        while at_ < end:
            if measured_kw is not None and at_ - now < sp.MEASURED_SPAN:
                out.append(measured_kw)
            else:
                mid = at_ + sp.SLOT / 2
                j = bisect_right(starts, mid) - 1
                covered = j >= 0 and slots[j].end > mid
                out.append(slots[j].export_kw if covered else (measured_kw or 0.0))
            at_ += sp.SLOT
        return out


# --- day types: (actual PV kW by local time, forecast PV kW by local time) -------------------
def minutes_of(loc):
    return loc.hour * 60 + loc.minute


def clear(loc):
    return sunny_summer(loc)


def patchy(loc, sun=25, cloud=15):
    return sunny_summer(loc) * (1.0 if (minutes_of(loc) - 360) % (sun + cloud) < sun else 0.15)


def cloud_from(hour):
    return lambda loc: sunny_summer(loc) if loc.hour + loc.minute / 60 < hour else cloudy(loc)


def dips(loc):  # clear, with a 5 minute cloud every 40 minutes
    return sunny_summer(loc) * (0.2 if minutes_of(loc) % 40 < 5 else 1.0)


def half(loc):
    return 0.6 * sunny_summer(loc)


DAYS = {
    "clear, forecast clear": (clear, clear),
    "clear, forecast pessimistic (1 Dec)": (clear, cloudy),
    "patchy, forecast patchy": (patchy, half),
    "sun until 11:30 then cloud, forecast right": (cloud_from(11.5), cloud_from(11.5)),
    "clear with 5 min dips, forecast clear": (dips, clear),
}


def run(settings, pv, forecast_pv, days=5, ct=True, cls=sp.SimplePolicy, holes=False, start=None):
    start = start or at(MON, 0)
    policy, tank = cls(settings, TARIFFS), Tank(50.0, sp.BASELINE, settings)
    seen, last_cmd, forecast, sent = (50, start), None, (), []
    session = False
    cooldown_until = None
    first_starts = {}
    out = dict(
        commands=0,
        boost_starts=0,
        withdrawals=0,
        solar_boost_kwh=0.0,
        grid_boost_kwh=0.0,
        budget_blocked_min=0,
    )
    cost = 0.0
    max_in_24h = 0
    ready = 0
    later = min((t.rate for t in TARIFFS if t.kind != "peak"), default=0)
    for i in range(days * 24 * 60):
        now = start + i * MIN
        loc = now.astimezone(m.HOBART)
        if loc.strftime("%H:%M") == "19:30":
            tank.t -= 5.0  # evening use
        if loc.strftime("%H:%M") == "06:45":
            tank.t -= 3.0
        tank.minute()
        pv_kw = pv(loc)
        grid = HOUSE_KW + (settings.element_kw if tank.element else 0.0) - pv_kw
        heater = settings.element_kw if tank.element else 0.0
        if ct:
            policy.add_meter(now, grid, heater_kw=heater)
        else:
            # Real CT-free runtime (executor.py) never credits nominal element draw.
            policy.add_meter(now, grid, heater_kw=0.0)
        if i % 30 == 0:
            seen = (round(tank.t), now)
            slots = []
            for k in range(
                36 if forecast_pv is not None else 0
            ):  # None = no forecast at all (EMHASS missing)
                if holes and k % 2 == 1:
                    continue  # an incomplete forecast: every second half hour is missing
                mid = (now + timedelta(minutes=30 * k + 15)).astimezone(m.HOBART)
                slots.append(
                    m.Forecast(
                        now + timedelta(minutes=30 * k),
                        now + timedelta(minutes=30 * (k + 1)),
                        forecast_pv(mid) - HOUSE_KW,
                    )
                )
            forecast = tuple(slots)
        in24 = sum(1 for t in sent if now - t < timedelta(hours=24))
        max_in_24h = max(max_in_24h, in24)
        snapshot = sp.Snapshot(
            now,
            tank.state,
            seen[0],
            seen[1],
            forecast,
            last_cmd,
            heater_meter_valid=ct,
            ct_free_solar_valid=not ct,
            optional_session_active=session,
            optional_cooldown_until=cooldown_until,
            optional_allowed=in24 < MAX_COMMANDS,
            measured_element_kw=heater if (ct and tank.element) else None,
        )
        d = policy.decide(snapshot)
        if d.plan.get(
            "boost_reason"
        ) == "optional_budget_reserved_for_essential_heat" and policy.surplus_qualified(now):
            out["budget_blocked_min"] += 1
        if d.command:
            out["commands"] += 1
            sent.append(now)
            if d.state == sp.STORAGE and d.plan.get("heating_role") == "optional":
                out["boost_starts"] += 1
                first_starts.setdefault(loc.date(), minutes_of(loc))
            if d.reason in WITHDRAWALS:
                cooldown_until = now + timedelta(minutes=10)
                out["withdrawals"] += 1
            tank.state, last_cmd = d.state, now
            session = d.plan.get("heating_role") == "optional"
        if tank.element:
            solar = min(settings.element_kw, max(0.0, pv_kw - HOUSE_KW))
            grid_part = settings.element_kw - solar
            rate = m.tariff_at(now, TARIFFS, settings.tariff_clock).rate
            cost += (solar * settings.feed_in_rate + grid_part * rate) / 60
            if tank.state == sp.STORAGE:
                out["solar_boost_kwh"] += solar / 60
                out["grid_boost_kwh"] += grid_part / 60
        if loc.strftime("%H:%M") == "15:55" and tank.t >= 60:
            ready += 1
    # value the heat left in the tank at the end against the start, at the off-peak rate
    stored = (tank.t - 50.0) * settings.kwh_per_c
    out["net_aud"] = round(cost - stored * later, 3)
    out["max_cmds_24h"] = max_in_24h
    out["first_start"] = (
        f"{int(sum(first_starts.values()) / len(first_starts)) // 60:02d}:{int(sum(first_starts.values()) / len(first_starts)) % 60:02d}"
        if first_starts
        else "-"
    )
    out["days_ready_by_peak"] = f"{ready}/{days}"
    for k in ("solar_boost_kwh", "grid_boost_kwh"):
        out[k] = round(out[k], 2)
    return out


def variants():
    base = sp.PolicySettings(peak_start_kw=START_KW)
    v = {"veto (today)": (base, sp.SimplePolicy)}
    for minutes in (10, 15, 20, 30):
        v[f"persist {minutes} min"] = (
            replace(base, forecast_doubt="persist", qualify_doubtful=timedelta(minutes=minutes)),
            sp.SimplePolicy,
        )
    return v


def table(rows, cols):
    print("| " + " | ".join(cols) + " |")
    print("|" + "---|" * len(cols))
    for r in rows:
        print("| " + " | ".join(str(r.get(c, "")) for c in cols) + " |")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json")
    ap.add_argument("--days", type=int, default=5)
    args = ap.parse_args()
    results = []
    cols = [
        "day type",
        "policy",
        "boost starts",
        "withdrawn",
        "solar boost kWh",
        "grid boost kWh",
        "commands",
        "max in 24h",
        "budget-blocked min",
        "ready by 16:00",
        "net A$",
    ]

    cols.insert(3, "first start")

    def record(label, name, r):
        results.append(
            {
                "day type": label,
                "policy": name,
                "boost starts": r["boost_starts"],
                "first start": r["first_start"],
                "withdrawn": r["withdrawals"],
                "solar boost kWh": r["solar_boost_kwh"],
                "grid boost kWh": r["grid_boost_kwh"],
                "commands": r["commands"],
                "max in 24h": r["max_cmds_24h"],
                "budget-blocked min": r["budget_blocked_min"],
                "ready by 16:00": r["days_ready_by_peak"],
                "net A$": r["net_aud"],
            }
        )

    print(f"### Sustain duration study ({args.days} weekdays per row, dedicated meter)\n")
    for label, (pv, fpv) in DAYS.items():
        for name, (settings, cls) in variants().items():
            record(label, name, run(settings, pv, fpv, args.days, True, cls))
    table(results, cols)

    print(
        "\n### Missing forecast slots (every second half hour absent), clear day, pessimistic forecast\n"
    )
    results.clear()
    pv, fpv = DAYS["clear, forecast pessimistic (1 Dec)"]
    base = sp.PolicySettings(peak_start_kw=START_KW)
    for name, settings, cls in [
        ("veto, slots missing = zero (today)", base, sp.SimplePolicy),
        ("veto, missing slots keep measured", base, CoveredAware),
        (
            "persist 20 min, slots missing = zero",
            replace(base, forecast_doubt="persist", qualify_doubtful=timedelta(minutes=20)),
            sp.SimplePolicy,
        ),
        (
            "persist 20 min, missing keep measured",
            replace(base, forecast_doubt="persist", qualify_doubtful=timedelta(minutes=20)),
            CoveredAware,
        ),
    ]:
        record(
            "clear, forecast pessimistic + holes",
            name,
            run(settings, pv, fpv, args.days, True, cls, holes=True),
        )
    table(results, cols)

    print("\n### Dedicated meter vs inferred element (no circuit meter), same policies\n")
    results.clear()
    for label in (
        "clear, forecast pessimistic (1 Dec)",
        "sun until 11:30 then cloud, forecast right",
    ):
        pv, fpv = DAYS[label]
        for name in ("veto (today)", "persist 20 min"):
            settings, cls = variants()[name]
            record(label + " [dedicated meter]", name, run(settings, pv, fpv, args.days, True, cls))
            record(label + " [no meter]", name, run(settings, pv, fpv, args.days, False, cls))
    table(results, cols)
    print("\n### Forecast disagreement: the sustain duration (forecast says cloud)\n")
    results.clear()
    pess = cloudy
    disagree = {
        "clear all day": clear,
        "sun until 11:30, then cloud": cloud_from(11.5),
        "sun until 13:00, then cloud": cloud_from(13.0),
        "patchy 25 min sun / 15 min cloud": patchy,
        "patchy 12 min sun / 18 min cloud": lambda loc: patchy(loc, 12, 18),
        "cloud until 11:00, then clear": lambda loc: (
            cloudy(loc) if loc.hour < 11 else sunny_summer(loc)
        ),
    }
    for label, pv in disagree.items():
        for name, (settings, cls) in variants().items():
            record(
                label + " [forecast pessimistic]",
                name,
                run(settings, pv, pess, args.days, True, cls),
            )
    table(results, cols)

    print(
        "\n### Fewer commands without more API use: qualify and withdraw timing (persist 20 min)\n"
    )
    results.clear()
    base = replace(
        sp.PolicySettings(peak_start_kw=START_KW),
        forecast_doubt="persist",
        qualify_doubtful=timedelta(minutes=20),
    )
    for label, pv, fpv in [
        ("patchy 25/15, forecast agrees", patchy, half),
        ("patchy 12/18, forecast agrees", lambda loc: patchy(loc, 12, 18), half),
        ("sun until 11:30 then cloud, forecast right", cloud_from(11.5), cloud_from(11.5)),
        ("clear, forecast clear", clear, clear),
    ]:
        for q, w in [(10, 10), (20, 10), (10, 15), (10, 20), (20, 15), (30, 20)]:
            s = replace(
                base,
                qualify=timedelta(minutes=q),
                qualify_doubtful=timedelta(minutes=max(q, 20)),
                withdraw=timedelta(minutes=w),
            )
            record(label, f"qualify {q} / withdraw {w}", run(s, pv, fpv, args.days, True))
    table(results, cols)
    print(
        "\n### Candidate simple policy: one number N starts (forecast in doubt) and stops (non-peak) a boost\n"
    )
    results.clear()
    everything = [
        ("clear, forecast clear", clear, clear),
        ("clear, forecast pessimistic", clear, cloudy),
        ("sun until 11:30 then cloud, forecast right", cloud_from(11.5), cloud_from(11.5)),
        ("sun until 13:00 then cloud, forecast pessimistic", cloud_from(13.0), cloudy),
        ("patchy 25/15, forecast agrees", patchy, half),
        ("patchy 25/15, forecast pessimistic", patchy, cloudy),
        ("patchy 12/18, forecast pessimistic", lambda loc: patchy(loc, 12, 18), cloudy),
        (
            "cloud until 11:00 then clear, forecast pessimistic",
            lambda loc: cloudy(loc) if loc.hour < 11 else sunny_summer(loc),
            cloudy,
        ),
        ("clear with 5 min dips", dips, clear),
    ]
    base = sp.PolicySettings(peak_start_kw=START_KW)
    candidates = {"veto (today, withdraw 10m)": base}
    # Vary ONLY qualify_doubtful while keeping the established 10-minute withdrawal safeguard
    # (boost_withdraw=None) and all other limits unchanged.
    for n in (10, 15, 20, 30):
        candidates[f"persist N = {n}m (withdraw 10m)"] = replace(
            base,
            forecast_doubt="persist",
            qualify_doubtful=timedelta(minutes=n),
            boost_withdraw=None,
        )
    totals = {
        k: dict(commands=0, net=0.0, grid=0.0, solar=0.0, blocked=0, maxc=0) for k in candidates
    }
    for label, pv, fpv in everything:
        for name, settings in candidates.items():
            r = run(settings, pv, fpv, args.days, True)
            record(label, name, r)
            t = totals[name]
            t["commands"] += r["commands"]
            t["net"] += r["net_aud"]
            t["grid"] += r["grid_boost_kwh"]
            t["solar"] += r["solar_boost_kwh"]
            t["blocked"] += r["budget_blocked_min"]
            t["maxc"] = max(t["maxc"], r["max_cmds_24h"])
    table(results, cols)
    print("\n### Totals over all day types above\n")
    table(
        [
            {
                "policy": k,
                "commands": v["commands"],
                "max in 24h": v["maxc"],
                "solar boost kWh": round(v["solar"], 1),
                "grid boost kWh": round(v["grid"], 1),
                "budget-blocked min": v["blocked"],
                "net A$": round(v["net"], 2),
            }
            for k, v in totals.items()
        ],
        [
            "policy",
            "commands",
            "max in 24h",
            "solar boost kWh",
            "grid boost kWh",
            "budget-blocked min",
            "net A$",
        ],
    )
    if args.json:
        Path(args.json).write_text(json.dumps(results, indent=2))


if __name__ == "__main__" and "--real" not in sys.argv:
    main()


# --------------------------------------------------------------------------------------------------
# Real-data replay: drive the simulator from recorded raw grid power (sensor.home_energy_grid_power,
# import-positive W -> export kW), falling back to goodwe_inverter_meter_active_power only if absent.
def real_surplus_by_minute(csv_path, tz_hours=11):
    """{local minute: kW of recorded net grid export} from raw recorded grid power.

    Uses raw sensor.home_energy_grid_power (import-positive W) rather than the controller's
    10-minute rolling median sensor so brief cloud dips are not smoothed away. Values are carried
    forward at most 2 minutes; unavailable/gaps become unknown (no surplus credited). Note: prior
    to Shelly commissioning (2 Dec 2026), any historical hot water element draw is embedded in
    recorded grid power; true Shelly-era surplus-excluding-element replay begins after commissioning.
    """
    import csv
    from datetime import datetime, timedelta, timezone

    rows = []
    source_used = None
    for target_entity, sign in (
        ("sensor.home_energy_grid_power", -1.0 / 1000.0),
        ("sensor.goodwe_inverter_meter_active_power", 1.0 / 1000.0),
    ):
        cand = []
        with open(csv_path, newline="", encoding="utf-8-sig") as handle:
            for row in csv.DictReader(handle):
                if row["entity_id"] != target_entity:
                    continue
                try:
                    at_ = datetime.fromisoformat(row["last_changed"].replace("Z", "+00:00"))
                except ValueError:
                    continue
                try:
                    value = float(row["state"]) * sign
                except ValueError:
                    cand.append((at_, None))
                    continue
                cand.append((at_, value))
        if cand:
            rows = cand
            source_used = target_entity
            break
    rows.sort(key=lambda r: r[0])
    out = {}
    local = timezone(timedelta(hours=tz_hours))
    for (t, v), (t2, _) in zip(rows, rows[1:], strict=False):
        if v is None:
            continue
        end = min(t2, t + timedelta(minutes=2))
        cursor = t.replace(second=0, microsecond=0)
        while cursor < end:
            out[cursor.astimezone(local).replace(tzinfo=None)] = max(0.0, v)
            cursor += timedelta(minutes=1)
    return out, source_used


def real_study(csv_path, start_day, num_days):
    surplus, source_used = real_surplus_by_minute(csv_path)

    def pv_for(loc):
        return surplus.get(loc.replace(tzinfo=None, second=0, microsecond=0), 0.0) + HOUSE_KW

    def oracle_forecast(
        loc,
    ):  # assumed perfect forecast: half-hour mean of the recorded net export
        base = loc.replace(tzinfo=None, minute=(loc.minute // 30) * 30, second=0, microsecond=0)
        vals = [surplus.get(base + timedelta(minutes=k), 0.0) for k in range(30)]
        return sum(vals) / 30 + HOUSE_KW

    base = sp.PolicySettings(peak_policy=sp.PEAK_SOLAR, peak_start_kw=START_KW)
    candidates = {"veto (today, withdraw 10m)": base}
    # Vary ONLY qualify_doubtful; preserve established 10-minute withdrawal, cooldown & command caps.
    for n in (10, 15, 20, 30):
        candidates[f"persist N = {n}m (withdraw 10m)"] = replace(
            base,
            forecast_doubt="persist",
            qualify_doubtful=timedelta(minutes=n),
            boost_withdraw=None,
        )
    scenarios = {
        "no forecast (assumed absent)": None,
        "pessimistic forecast (assumed cloudy)": cloudy,
        "oracle forecast (assumed perfect)": oracle_forecast,
    }
    end_day = start_day + timedelta(days=num_days - 1)
    print(
        f"### Uncoupled continuous recorded-grid replay: {start_day:%d %b} to {end_day:%d %b} ({num_days} days)\n"
    )
    print(
        f"- **Recorded input:** `{source_used}` (raw readings, 2-min max hold; pre-Shelly CT-free era, "
        "so historical element draw is embedded in recorded grid power)."
    )
    print(
        "- **Assumed forecasts:** actual historical EMHASS forecasts were not stored; three assumed forecast scenarios are compared."
    )
    print(
        "- **Simulated heater & safeguards:** continuous multi-day tank thermal model, live `peak_policy=solar_only`, "
        "fixed 10-min withdrawal (`boost_withdraw=None`), 10-min cooldown, 15-min spacing, 24-hour command cap (6 optional). "
        "Estimated A$ values are simulated, not guaranteed real-world savings.\n"
    )
    print(
        "| assumed forecast | policy (withdraw fixed at 10m) | boost starts | withdrawn | solar boost kWh | grid boost kWh | commands | max in 24h | budget-blocked min | est. net A$ |"
    )
    print("|---|---|---|---|---|---|---|---|---|---|")
    start = datetime(start_day.year, start_day.month, start_day.day, tzinfo=m.HOBART).astimezone(
        m.UTC
    )
    for sname, fpv in scenarios.items():
        for name, settings in candidates.items():
            r = run(settings, pv_for, fpv, num_days, True, sp.SimplePolicy, start=start)
            print(
                f"| {sname} | {name} | {r['boost_starts']} | {r['withdrawals']} | {r['solar_boost_kwh']:.1f} | {r['grid_boost_kwh']:.1f} | {r['commands']} | {r['max_cmds_24h']} | {r['budget_blocked_min']} | {r['net_aud']:.2f} |"
            )


if __name__ == "__main__" and "--real" in sys.argv:
    from datetime import date, datetime

    path = sys.argv[sys.argv.index("--real") + 1]
    real_study(path, date(2026, 11, 23), 9)  # 23 Nov to 01 Dec continuous (7 weekdays + weekend)
