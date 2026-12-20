//! Guidance for spending a budget, not an observation or a redemption.
//! Deadline pressure is determined once per refresh. It never grows just
//! because a plotted point is farther to the right in the same forecast.
use super::{
    BIN, DAY, HOUR, Point, SAME_WINDOW_RESET_TOLERANCE_MS, Sample, WEEK, WeightedOptions, Window,
    area, date, local_hour, ord, weekend, weighted,
};
use chrono::TimeZone;
use quota_model::observation::{CreditExpiry, LiveQuota};

pub(super) fn target(
    provider: &LiveQuota,
    win: Window<'_>,
    now: i64,
    opts: WeightedOptions,
) -> Option<u64> {
    if !opts.credit_deadline || win.period != WEEK {
        return None;
    }
    next_credit(&provider.credit_expiries, now, win.reset).map(|t| t as u64)
}

pub(super) fn next_credit(dates: &[CreditExpiry], now: i64, reset: i64) -> Option<i64> {
    dates
        .iter()
        .filter_map(|expiry| match expiry {
            CreditExpiry::EpochMs(t) => i64::try_from(*t).ok(),
            CreditExpiry::Rfc3339(s) => chrono::DateTime::parse_from_rfc3339(s)
                .ok()
                .map(|v| v.timestamp_millis()),
        })
        .filter(|&t| now < t && t < reset)
        .min()
}

/// A single mixture coefficient for the WHOLE projection. The default weekly
/// transition starts at 8 h, with a broad sustained effort by the final hour.
/// Shorter meters keep their learned shape for the first half of the cycle.
pub(super) fn pressure(period: i64, remaining_ms: i64, opts: WeightedOptions) -> f64 {
    let full = i64::from(opts.deadline_minutes.clamp(5, 360)) * 60_000;
    let begin = (8 * full).min(period / 2).max(2 * full);
    let x = ((remaining_ms - full) as f64 / (begin - full) as f64)
        .clamp(0., 1.)
        .powi(2);
    1. - smoothstep(x)
}

#[derive(Debug, PartialEq)]
struct WeeklyEvidence {
    rate: f64,
    confidence: f64,
}

fn smoothstep(x: f64) -> f64 {
    let x = x.clamp(0., 1.);
    x * x * (3. - 2. * x)
}

fn apply_recent_pace(points: &mut [Point], recent: f64) {
    let now = points[0].0;
    for (t, v) in points {
        let ahead = (*t - now) / HOUR as f64;
        if ahead >= 6. {
            break;
        }
        let weight = 0.55 * (-ahead).exp() * (1. - ahead / 6.);
        let delta = recent - *v;
        *v += weight * delta;
    }
}

/// The daily rhythm is useful immediately. Shortening the forecast needs
/// separate evidence of sustained demand within this quota window.
fn weekly_evidence(
    rows: &[Sample<'_>],
    win: Window<'_>,
    now: i64,
    gap: f64,
) -> Option<WeeklyEvidence> {
    let from = (now - DAY).max(win.start());
    let gap = gap.clamp(1., 5.);
    let mut current = rows
        .iter()
        .rev()
        .copied()
        .filter(|p| p.t <= now)
        .take_while(|p| p.t >= from)
        .filter(|p| p.window.id == win.id && p.window.period == win.period);
    let mut newer = current.next()?;
    let matches_window =
        |p: Sample<'_>| p.window.reset.abs_diff(win.reset) <= SAME_WINDOW_RESET_TOLERANCE_MS;
    if !matches_window(newer) || (now - newer.t) as f64 > newer.interval as f64 * gap {
        return None;
    }

    let mut recent_run = 0;
    let mut continuous = true;
    let mut covered = 0;
    let mut used = 0.;
    for older in current {
        // Samples are sorted, and the last row at a repeated time wins.
        if older.t == newer.t {
            continue;
        }
        if !matches_window(older) || older.plan != newer.plan || older.remaining < newer.remaining {
            break;
        }
        if super::pace::valid_pair(older, newer, gap) {
            if continuous {
                recent_run += newer.t - older.t;
            }
            covered += newer.t - older.t;
            used += older.remaining - newer.remaining;
        } else {
            continuous = false;
        }
        newer = older;
    }
    if covered <= 4 * HOUR || recent_run == 0 {
        return None;
    }
    // Count only valid pairs. A single poll after a gap must not restore
    // yesterday's confidence; rebuild it over the existing one-hour pace window.
    let coverage = smoothstep((covered - 4 * HOUR) as f64 / (DAY - 4 * HOUR) as f64);
    Some(WeeklyEvidence {
        rate: used * HOUR as f64 / covered as f64,
        confidence: coverage * smoothstep(recent_run as f64 / HOUR as f64),
    })
}

/// Stop inside the first segment that exhausts the balance.
fn fit_until_empty(points: &mut Vec<Point>, left: f64) -> bool {
    let mut needed = left;
    for i in 1..points.len() {
        let (a, start) = points[i - 1];
        let (b, end) = points[i];
        let hours = (b - a) / HOUR as f64;
        let amount = (start + end) * 0.5 * hours;
        if amount < needed {
            needed -= amount;
            continue;
        }
        // Integral of a linearly varying rate. This form also works for
        // a horizontal segment and avoids cancellation for nearly flat ones.
        let per_hour = needed / hours;
        let rate = (start * start + 2. * (end - start) * per_hour)
            .max(0.)
            .sqrt();
        let fraction = (2. * per_hour / (start + rate)).clamp(0., 1.);
        let at = a + fraction * (b - a);
        points.truncate(i + 1);
        points[i] = (at, rate);
        return true;
    }
    false
}

#[derive(Default)]
pub(super) struct Projection {
    pub near_limit: bool,
    pub points: Vec<Point>,
    pub depletion_at: Option<u64>,
    pub pressure: f64,
    pub advice_active: bool,
}

// Clip an already computed curve without fitting it again.
fn through(points: &[Point], end: i64) -> Vec<Point> {
    let mut result: Vec<Point> = Vec::new();
    for &point in points {
        if point.0 > end as f64 {
            if let Some(&(t, rate)) = result.last().filter(|p| p.0 < end as f64) {
                let f = (end as f64 - t) / (point.0 - t);
                result.push((end as f64, rate + f * (point.1 - rate)));
            }
            break;
        }
        result.push(point);
    }
    result
}

/// Allocate only the projected unused balance. Natural rates remain the input,
/// and the transition favors the learned rhythm until expiry is imminent.
fn advise(
    points: &mut [Point],
    period: i64,
    now: i64,
    end: i64,
    left: f64,
    extra: f64,
    opts: WeightedOptions,
) -> f64 {
    let used = left - extra;
    let span = (end - now) as f64;
    let urgency = pressure(period, end - now, opts);
    // A large surplus needs additional opportunities across the remaining time,
    // not just amplification of a narrow habitual peak at the deadline.
    let spread = urgency.max((extra / left).clamp(0., 1.));
    let mean = used * HOUR as f64 / span;
    let mut allocation: Vec<_> = points
        .iter()
        .map(|&(t, rate)| {
            let x = ((t - now as f64) / span).clamp(0., 1.);
            let near = urgency + (1. - urgency) * smoothstep(x);
            let relative = if mean > f64::EPSILON { rate / mean } else { 1. };
            let habit = relative / (1. + spread * (relative - 1.).max(0.));
            let broad = 1. - 0.65 * (2. * x - 1.).powi(2);
            (t, near * ((1. - spread) * habit + spread * broad))
        })
        .collect();
    let mut mass = area(&allocation);
    // A remaining interval may contain only observed rest. Spread the advice
    // across that interval rather than concentrating it in a boundary bin.
    if mass <= f64::EPSILON {
        for (t, rate) in &mut allocation {
            *rate = urgency + (1. - urgency) * smoothstep((*t - now as f64) / span);
        }
        mass = area(&allocation);
    }
    if mass.is_finite() && mass > 0. {
        for (point, weight) in points.iter_mut().zip(allocation) {
            point.1 += extra * weight.1 / mass;
        }
    }
    urgency
}

pub(super) fn projection<T: TimeZone>(
    tz: &T,
    rows: &[Sample<'_>],
    win: Window<'_>,
    now: i64,
    end: i64,
    left: f64,
    opts: WeightedOptions,
    continuing: bool,
) -> Projection {
    if left <= 0. || now >= win.reset {
        return Projection::default();
    }
    // Historical rushes depend on the observations, never on today's display preferences.
    let habit = WeightedOptions {
        deadline_minutes: WeightedOptions::default().deadline_minutes,
        ..opts
    };
    let Some(data) =
        weighted::collect(tz, rows, win, now, habit, true).filter(|d| d.all.observed > 0)
    else {
        return Projection::default();
    };
    let learned = (data.all.mean() > 0.).then(|| {
        let d = &data;
        // Keep Advanced's observed daily rhythm, including quiet hours.
        // Only splitting that rhythm by day type needs multiple dates.
        let sigma = f64::from(opts.sigma_minutes);
        let typical = d.all.mean();
        // A short initial session cannot establish a week of recurring
        // usage. Current pace is added separately, after this habit fit.
        let rhythm = if win.period == WEEK {
            smoothstep(d.all.observed as f64 / (DAY / 2) as f64)
        } else {
            1.
        };
        let today = date(tz, now as f64).map(ord);
        let week = today.and_then(|day| d.calendar.fit(day, sigma));
        let group_trust = d.calendar.group_coverage()
            * d.groups
                .iter()
                .map(|g| {
                    (g.dates.len().saturating_sub(1) as f64 / 2.).min(1.)
                        * (g.observed as f64 / DAY as f64).min(1.)
                })
                .fold(1., f64::min);
        let profile_for =
            |slots: &weighted::Slots| weighted::smooth(slots, sigma, win.period == WEEK);
        let groups = (group_trust > 0.).then(|| d.groups.each_ref().map(profile_for));
        let base = profile_for(&d.all);
        let recent = today.zip(d.recent_days.as_ref()).map(|(day, days)| {
            let evidence = d
                .calendar
                .recent(day, local_hour(tz, now as f64 / HOUR as f64));
            let profile = (d.all.observed > DAY && days.mean() > 0.).then(|| profile_for(days));
            (evidence, profile)
        });
        let expected = move |day: i32, h: f64| {
            let mut v = base.at(h);
            if let Some(groups) = &groups {
                let by_day = groups[weekend(day) as usize].at(h);
                v += (by_day - v) * group_trust;
            }
            week.as_ref().map_or(v, |p| p.blend(day, h, v))
        };
        // Only adjust the rest of today, never future dates or the history.
        let factor = today.map_or(1., |day| {
            d.calendar.today_factor(day, typical, |h| expected(day, h))
        });
        move |t: f64| {
            let h = local_hour(tz, t / HOUR as f64);
            let day = date(tz, t).map(ord);
            let mut v = expected(day.unwrap_or_default(), h);
            let ahead = (t - now as f64) / HOUR as f64;
            if let Some((evidence, profile)) = &recent {
                let (coverage, quiet) = evidence.evidence(h);
                // Short horizons favor the latest matching clock times.
                // Even a fully learned week should not erase a new routine.
                let near = 0.9 * (-ahead / 36.).exp2();
                if let Some(profile) = profile {
                    v += (profile.at(h) - v) * coverage * near;
                }
                // Without reliable contrary evidence, keep measured rest
                // across the full projection instead of filling it with noise.
                let contrast = ((v / typical - 0.05) / 0.15).clamp(0., 1.);
                let protect = 1. - contrast * (1. - near);
                v *= 1. - quiet * coverage * protect;
            }
            if day == today {
                v *= factor;
            }
            (typical * (1. - rhythm) + v * rhythm).max(0.) * rhythm
        }
    });
    // Fit once over the official window. Advice deadlines cannot alter demand.
    let span = win.reset - now;
    // Sample even the last few minutes with enough resolution for the outline.
    let count = ((span + BIN - 1) / BIN).max(32).min(span);
    let mut base: Vec<_> = (0..=count)
        .map(|i| {
            let t = (now + span * i / count) as f64;
            (t, learned.as_ref().map_or(0., |f| f(t)))
        })
        .collect();
    let mean = area(&base) * HOUR as f64 / span as f64;
    // Calibrate demand from observations, with no required-to-spend rate.
    if win.period == WEEK && mean > 0. {
        if let Some(evidence) = weekly_evidence(rows, win, now, opts.gap_factor) {
            let demand = mean + evidence.confidence * (mean.min(evidence.rate) - mean);
            for (_, rate) in &mut base {
                *rate *= demand / mean;
            }
        }
    }
    if let Some(recent) = data.recent_rate {
        apply_recent_pace(&mut base, recent);
    }
    let depleted = fit_until_empty(&mut base, left);
    let depletion_at = depleted.then(|| base.last().unwrap().0.round() as u64);
    let mut result = Projection {
        points: base,
        depletion_at,
        ..Default::default()
    };
    if let Some(t) = depletion_at.filter(|&t| t <= end as u64) {
        result.near_limit = t < end as u64 || continuing;
        return result;
    }

    // Once at risk, do not flip back to spending advice on a sub-rounding
    // surplus. Never retain yesterday's time or modify the demand estimate.
    let eligible = opts.show_usage_advice && end - now < win.period / 2;
    if !continuing && !eligible {
        return result;
    }
    let mut points = through(&result.points, end);
    let extra = left - area(&points);
    if continuing && extra <= 0.5_f64.min(left * 0.01) {
        result.near_limit = true;
    } else if eligible && extra > f64::EPSILON {
        result.pressure = advise(&mut points, win.period, now, end, left, extra, opts);
        result.advice_active = true;
        result.points = points;
    }
    result
}

#[cfg(test)]
pub(super) fn guide<T: TimeZone>(
    tz: &T,
    rows: &[Sample<'_>],
    win: Window<'_>,
    now: i64,
    end: i64,
    left: f64,
    opts: WeightedOptions,
    continuing: bool,
) -> Vec<Point> {
    projection(tz, rows, win, now, end, left, opts, continuing).points
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Mode, calculate_in};
    use chrono::Utc;
    use serde_json::json;

    #[test]
    fn depletion_integrates_quiet_hours_and_interpolates_the_final_segment() {
        let t = |h: f64| h * HOUR as f64;
        let mut curve = vec![(0., 0.), (t(2.), 0.), (t(4.), 8.), (t(6.), 8.)];
        // The first half of the ramp spends two points.
        assert!(fit_until_empty(&mut curve, 2.));
        assert_eq!(curve, vec![(0., 0.), (t(2.), 0.), (t(3.), 4.)]);
        assert!((area(&curve) - 2.).abs() < 1e-8);
        let mut falling = vec![(0., 8.), (t(2.), 0.)];
        assert!(fit_until_empty(&mut falling, 6.));
        assert_eq!(falling.last(), Some(&(t(1.), 4.)));
    }

    #[test]
    fn weekly_evidence_ignores_gaps_and_requires_a_fresh_pair() {
        let now = 2 * WEEK;
        let win = Window {
            id: "secondary_window",
            period: WEEK,
            reset: now + 60 * HOUR,
        };
        let sample = |ago: i64, remaining| Sample {
            window: win,
            t: now - ago * HOUR,
            remaining,
            interval: HOUR,
            plan: Some("plus"),
            capped: false,
            credit_deadline: None,
        };
        let evidence = |rows: &[Sample<'_>]| weekly_evidence(rows, win, now, 1.5);
        let cap = |rows: &[Sample<'_>]| evidence(rows).map(|e| e.rate);

        assert_eq!(cap(&[sample(96, 90.), sample(0, 5.)]), None);
        let mut stale: Vec<_> = (6..=18)
            .rev()
            .map(|ago| sample(ago, 36. + ago as f64))
            .collect();
        stale.push(sample(0, 5.));
        assert_eq!(cap(&stale), None, "a fresh singleton is not a fresh pair");

        let resumed: Vec<_> = std::iter::once(sample(96, 98.))
            .chain((0..=12).rev().map(|ago| sample(ago, 5. + 2. * ago as f64)))
            .collect();
        assert_eq!(cap(&resumed), Some(2.));
        let twelve = evidence(&resumed).unwrap().confidence;
        let eight = evidence(&resumed[5..]).unwrap().confidence;
        assert!(0. < eight && eight < twelve && twelve < 1.);
        assert_eq!(cap(&resumed[9..]), None, "four hours are the lower edge");

        let full: Vec<_> = (0..=24)
            .rev()
            .map(|ago| sample(ago, 25. + 2. * ago as f64))
            .collect();
        assert_eq!(cap(&full), Some(2.));
        assert_eq!(evidence(&full).unwrap().confidence, 1.);
        let intermittent: Vec<_> = full
            .iter()
            .copied()
            .filter(|row| !(6..=9).contains(&((now - row.t) / HOUR)))
            .collect();
        assert_eq!(cap(&intermittent), Some(2.));
        assert!(evidence(&intermittent).unwrap().confidence < 1.);
        let mut capped = full.clone();
        for row in capped.iter_mut().take(20) {
            row.capped = true;
        }
        assert_eq!(cap(&capped), None, "short-window caps are not observations");
        let mut refilled = full;
        for row in refilled.iter_mut().rev().take(5) {
            row.remaining += 20.;
        }
        assert_eq!(cap(&refilled), None, "do not reuse pre-recovery usage");
    }

    #[test]
    fn a_restart_affects_only_the_near_term() {
        let mut curve: Vec<_> = (0..=48).map(|i| ((i * BIN) as f64, 0.1)).collect();
        apply_recent_pace(&mut curve, 4.);
        assert!(curve[0].1 > curve[24].1);
        assert_eq!(curve[24].1, 0.1);
        assert_eq!(curve[48].1, 0.1);
    }

    #[test]
    fn measured_nights_follow_advanced_even_on_day_one_but_gaps_are_not_rest() {
        // Sunday through Wednesday: only one weekend date, so no day-type split yet.
        let now = 6 * DAY + 14 * HOUR;
        let win = Window {
            id: "secondary_window",
            period: WEEK,
            reset: now + 2 * DAY,
        };
        let opts = WeightedOptions {
            show_usage_advice: false,
            ..Default::default()
        };
        for (hours, offline) in [(12, false), (24, false), (72, false), (72, true)] {
            let mut rows = Vec::new();
            let mut remaining = 100.;
            for i in 0..=hours * 12 {
                let t = now - hours * HOUR + i * HOUR / 12;
                let hour = (t % DAY) / HOUR;
                if offline && hour < 8 {
                    continue;
                }
                rows.push(Sample {
                    t,
                    window: win,
                    remaining,
                    interval: HOUR / 12,
                    plan: None,
                    capped: false,
                    credit_deadline: None,
                });
                if hour >= 8 {
                    remaining -= 0.05;
                }
            }
            let advanced = weighted::fit(&Utc, &rows, win, now, opts).unwrap();
            let points = guide(&Utc, &rows, win, now, win.reset, remaining, opts, false);
            let at = |h: i64| {
                points
                    .iter()
                    .find(|p| p.0 == (7 * DAY + h * HOUR) as f64)
                    .unwrap()
                    .1
            };
            let ratio = at(4) / at(12);
            // A fully observed rest may reach zero even where Gaussian tails
            // leave a small positive rate in Advanced.
            assert!(ratio <= advanced.at(4.) / advanced.at(12.) + 1e-5);
            if !offline && hours >= 24 {
                assert_eq!(at(4), 0.);
                assert_eq!(points[152].1, 0.); // second forecast night, 04:00
            }
            assert!(if offline { ratio > 0.99 } else { ratio < 0.05 });
        }
    }

    #[test]
    fn advice_uses_only_the_surplus_and_never_changes_natural_depletion() {
        let now = WEEK;
        let win = Window {
            id: "secondary_window",
            reset: now + 2 * DAY,
            period: WEEK,
        };
        let rows: Vec<_> = (0..=24)
            .rev()
            .map(|h| Sample {
                window: win,
                t: now - h * HOUR,
                remaining: 50. + h as f64,
                interval: HOUR,
                plan: None,
                capped: false,
                credit_deadline: None,
            })
            .collect();
        let run = |end, show_usage_advice, continuing| {
            projection(
                &Utc,
                &rows,
                win,
                now,
                end,
                25.,
                WeightedOptions {
                    show_usage_advice,
                    ..Default::default()
                },
                continuing,
            )
        };
        let forecast = run(win.reset, false, false);
        let at = forecast.depletion_at.unwrap() as i64;
        let early = run(win.reset, true, false);
        assert!(!early.advice_active && early.near_limit);
        assert_eq!(early.points, forecast.points);
        let end = at - HOUR;
        let advice = run(end, true, false);
        assert!(advice.advice_active);
        assert_eq!(advice.depletion_at, forecast.depletion_at);
        assert_eq!(run(end, false, false).points, forecast.points);
        assert_eq!(advice.points.last().unwrap().0, end as f64);
        assert!((area(&advice.points) - 25.).abs() < 1e-8);
        assert!(advice.points.windows(2).all(|w| w[0].0 < w[1].0));
        assert!(!run(at, true, false).advice_active);
        assert!(run(at - 1000, true, true).near_limit);
        assert!(run(end, true, true).advice_active);
    }

    #[test]
    fn no_history_is_unknown_and_half_cycle_is_exclusive() {
        let now = WEEK;
        let win = Window {
            id: "secondary_window",
            reset: now + WEEK - HOUR,
            period: WEEK,
        };
        let idle = |t| Sample {
            window: win,
            t,
            remaining: 50.,
            interval: HOUR,
            plan: None,
            capped: false,
            credit_deadline: None,
        };
        let run = |rows: &[Sample], end| {
            projection(&Utc, rows, win, now, end, 50., Default::default(), false)
        };
        assert!(run(&[idle(now)], win.reset).points.is_empty());
        let observations = [idle(now - HOUR), idle(now)];
        assert!(!run(&observations, now + WEEK / 2).advice_active);
        for end in [now + WEEK / 2 - 1, now + 1] {
            let result = run(&observations, end);
            assert!(result.advice_active);
            assert!((area(&result.points) - 50.).abs() < 1e-7);
        }
    }

    #[test]
    fn wholly_idle_horizon_keeps_the_budget_finite() {
        let win = Window {
            id: "secondary_window",
            period: WEEK,
            reset: WEEK,
        };
        let rows: Vec<_> = (0_i64..=26)
            .map(|h| Sample {
                t: h * HOUR,
                window: win,
                remaining: 100. - (h - 8).clamp(0, 16) as f64,
                interval: HOUR,
                plan: None,
                capped: false,
                credit_deadline: None,
            })
            .collect();
        let opts = WeightedOptions {
            sigma_minutes: 5,
            ..Default::default()
        };
        let points = guide(&Utc, &rows, win, 26 * HOUR, 30 * HOUR, 84., opts, false);
        assert!((area(&points) - 84.).abs() < 1e-8);
        assert!(points[points.len() / 2].1 > points[0].1);
    }

    #[test]
    fn only_adaptive_uses_next_weekly_credit_without_moving_reset() {
        let now = 1_800_000_000_000i64;
        let reset = now + 2 * DAY;
        let credit = now + HOUR;
        let iso = chrono::DateTime::from_timestamp_millis(credit)
            .unwrap()
            .to_rfc3339();
        let s = json!({"providers":{"codex":{"dataAt":now,"data":{"credits":2,"creditExpiries":[null,now-1,now+DAY,iso],
            "windows":[{"id":"secondary_window","periodMs":WEEK,"resetAt":reset,"usedPercent":64},
                       {"id":"primary_window","periodMs":5*HOUR,"resetAt":now+3*HOUR,"usedPercent":70}]}}}});
        for mode in Mode::ALL {
            let plots = calculate_in(&s, mode, now as u64, &Utc).unwrap();
            let p = &plots[0];
            assert_eq!(p.reset_at, reset as u64);
            assert_eq!(plots[1].credit_target, None);
            if mode == Mode::Off {
                assert!(p.guide.is_empty());
                continue;
            }
            if mode != Mode::Adaptive {
                assert!((p.total - 36.).abs() < 1e-8);
            }
            if mode == Mode::Adaptive {
                assert_eq!(p.credit_target, Some(credit as u64));
            } else {
                assert_eq!(p.credit_target, None);
                assert_eq!(p.guide.last().unwrap()[0], 1.);
            }
        }
    }

    #[test]
    fn weekday_and_weekend_remain_distinct() {
        let win = Window {
            id: "secondary_window",
            period: WEEK,
            reset: 3 * WEEK,
        };
        let mut rows = vec![];
        // 1970-01-01 is Thursday. Two weeks at constant rates within each day type.
        for d in 0..14 {
            let mut x = 100.;
            for h in 0..=24 {
                let t = d * DAY + h * HOUR;
                rows.push(Sample {
                    t,
                    window: Window {
                        reset: (d / 7 + 1) * WEEK,
                        ..win
                    },
                    remaining: x,
                    interval: HOUR,
                    plan: None,
                    capped: false,
                    credit_deadline: None,
                });
                x -= if matches!(d % 7, 2 | 3) { 0.04 } else { 0.4 };
            }
        }
        let now = 2 * WEEK;
        let p = guide(
            &Utc,
            &rows,
            win,
            now,
            3 * WEEK,
            40.,
            Default::default(),
            false,
        );
        let at = |h: i64| p.iter().find(|p| p.0 == (now + h * HOUR) as f64).unwrap().1;
        assert!(at(36) > at(60) * 2.);
    }

    #[test]
    fn weekly_fit_learns_different_weekdays_without_changing_advanced() {
        // Unix day zero is Thursday. Repeated busy Thursdays, quiet Fridays,
        // including a single holiday on the most recent Thursday.
        let now = 8 * WEEK;
        let win = Window {
            id: "secondary_window",
            period: WEEK,
            reset: now + WEEK,
        };
        let mut rows = vec![];
        for w in 0..8 {
            let mut remaining = 100.;
            for h in 0..=168 {
                rows.push(Sample {
                    window: Window {
                        reset: (w + 1) * WEEK,
                        ..win
                    },
                    t: w * WEEK + h * HOUR,
                    remaining,
                    interval: HOUR,
                    plan: None,
                    capped: false,
                    credit_deadline: None,
                });
                remaining -= match h / 24 {
                    0 if w == 7 => 0.,
                    0 => 0.9,
                    1 => 0.1,
                    _ => 0.4,
                };
            }
        }
        let opts = WeightedOptions::default();
        let last_two = &rows[6 * 169..];
        let adv = |r: &[Sample<'_>]| weighted::fit(&Utc, r, win, now, opts).unwrap();
        assert_eq!(adv(&rows).at(12.), adv(last_two).at(12.));
        let ratio = |r: &[Sample<'_>]| {
            let p = guide(&Utc, r, win, now, win.reset, 50., opts, false);

            p[12 * 4].1 / p[36 * 4].1
        };
        // The near-term template blends out between Thursday and Friday.
        // Both runs see the same three recent days. Only the longer one can
        // distinguish these weekdays beyond that horizon-dependent effect.
        let short = ratio(last_two);
        let long = ratio(&rows);
        assert!((0.8..1.25).contains(&short), "short {short}");
        assert!(long > short * 1.7, "short {short}, long {long}");
        let week = weighted::collect(&Utc, &rows, win, now, opts, true)
            .unwrap()
            .calendar
            .fit(ord(date(&Utc, now as f64).unwrap()), 90.)
            .unwrap();
        let thu = ord(date(&Utc, now as f64).unwrap());
        assert!(week.blend(thu, 12., 0.4) > 7. * week.blend(thu + 1, 12., 0.4));
    }

    #[test]
    fn recent_schedule_change_wins_nearby_but_weekly_habits_return_later() {
        let now = 8 * WEEK;
        let win = Window {
            id: "secondary_window",
            period: WEEK,
            reset: now + WEEK,
        };
        let mut rows = vec![];
        // Eight weeks of even activity. Over the last three days the user
        // starts sleeping at night and working more intensively at midday.
        for w in 0..8 {
            let mut left = 100.;
            for h in 0..=168 {
                let t = w * WEEK + h * HOUR;
                rows.push(Sample {
                    window: Window {
                        reset: (w + 1) * WEEK,
                        ..win
                    },
                    t,
                    remaining: left,
                    interval: HOUR,
                    plan: None,
                    capped: false,
                    credit_deadline: None,
                });
                left -= if t < now - 3 * DAY {
                    0.3
                } else {
                    match h % 24 {
                        0..=7 => 0.,
                        8..=15 => 0.6,
                        _ => 0.3,
                    }
                };
            }
        }
        let p = guide(
            &Utc,
            &rows,
            win,
            now,
            win.reset,
            75.,
            Default::default(),
            false,
        );
        let at = |day: usize, hour: usize| p[(day * 24 + hour) * 4].1;
        assert!(at(0, 4) < 0.1 * at(0, 12));
        assert!(at(1, 4) < at(3, 4) && at(3, 4) < at(6, 4));
        assert!(at(1, 12) > at(3, 12) && at(3, 12) > at(6, 12));
    }
}
