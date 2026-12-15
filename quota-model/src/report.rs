//! Cycle usage is the provider's cumulative reading. Continuous runs are
//! needed only for allocating consumption over time and drawing curves.
use crate::{
    Meter,
    history::{Sample, Span, WEEK},
    observation::{Observation, Observations},
};

#[derive(Default)]
pub struct UsageReport {
    pub runs: Vec<Vec<Sample>>,
    pub cycles: Vec<Cycle>,
}

impl UsageReport {
    pub fn average_cycle_usage(&self) -> Option<f64> {
        let mut total = 0.;
        let mut count = 0;
        for cycle in self.cycles.iter().filter(|c| c.complete) {
            total += cycle.used;
            count += 1;
        }
        (count > 0).then(|| total / f64::from(count))
    }
}

pub struct Cycle {
    /// First and last samples in the report, not inferred reset times.
    pub start: u64,
    pub end: u64,
    /// False when the first visible sample is already mid-cycle.
    pub reset: bool,
    /// Both boundaries in range, with an official reading near the end.
    pub complete: bool,
    /// Official usedPercent as of end. The final value before reset may be unknown.
    pub used: f64,
}

fn starts_cycle(a: &Observation, b: &Observation) -> bool {
    // Idle deadlines can drift until first use. A new window after expiry
    // also identifies a reset across a gap, even if already partly used.
    let advanced = b.reset > a.reset.saturating_add(1_000);
    let expired = a.reset <= b.time + 1_000;
    let restarted = a.used > 0. && b.reset.saturating_sub(b.period) + 1_000 >= a.time;
    (advanced && (expired || restarted)) || (a.used > 0. && b.used == 0.)
}

fn closed_in_range(last: &Observation, next: Option<&Observation>, limit: u64, gap: f64) -> bool {
    // Use the next window only as evidence of an early reset, even when its
    // first sample is beyond the right edge. Never include that sample's usage.
    let mut end = last.reset;
    if let Some(p) = next {
        if p.period == last.period && p.plan == last.plan && starts_cycle(last, p) {
            let start = p.reset.saturating_sub(p.period);
            end = end.min(
                if p.reset > last.reset && (last.time..=p.time).contains(&start) {
                    start
                } else {
                    p.time
                },
            );
        } else if p.time < end {
            return false;
        }
    }
    // Missing interior samples do not erase cumulative usage. A missing tail
    // can hide more spending unless the allowance was already exhausted.
    end <= limit
        && (last.used == 100.
            || (last.valid_interval
                && end.saturating_sub(last.time) <= (last.interval as f64 * gap) as u64))
}

/// History from a single already-scoped account. Keep a predecessor for
/// detecting an event on the first displayed sample, never for billing it.
pub fn usage_report(
    input: &Observations,
    meter: &Meter,
    span: Span,
    gap_factor: f64,
) -> UsageReport {
    let mut report = UsageReport::default();
    let (Some(id), Some(period)) = (meter.id.as_deref(), meter.period_ms) else {
        return report;
    };
    if !(1..=WEEK).contains(&period) || span.start >= span.end {
        return report;
    }
    let mut points: Vec<_> = input.iter().filter(|p| p.id == id).collect();
    points.sort_by_key(|p| p.time);
    points.dedup_by(|last, first| {
        if last.time != first.time {
            return false;
        }
        *first = *last;
        true
    });

    let gap = gap_factor.clamp(1., 5.);
    let first = points.partition_point(|p| p.time < span.start);
    let mut starts_in_range = false;
    for i in first..points.len() {
        let p = points[i];
        if p.time > span.end || (span.previous && p.time == span.end) {
            break;
        }
        if p.period != period {
            continue;
        }
        // A slot can switch periods with the plan. Never join its two sides.
        let same = i
            .checked_sub(1)
            .map(|j| points[j])
            .filter(|q| q.period == period && q.plan == p.plan);
        let reset = same.is_some_and(|q| starts_cycle(q, p));
        let adjacent = same.is_some_and(|q| {
            q.time >= span.start
                && q.valid_interval
                && p.valid_interval
                && p.time - q.time <= (p.interval as f64 * gap) as u64
        });
        let continuous = adjacent
            && !reset
            && same.is_some_and(|q| p.used >= q.used && p.reset.abs_diff(q.reset) <= 1_000);
        if report.cycles.is_empty() || same.is_none() || reset {
            starts_in_range = p.reset.saturating_sub(period) >= span.start
                || (reset && same.is_some_and(|q| q.time >= span.start));
            report.cycles.push(Cycle {
                start: p.time,
                end: p.time,
                reset,
                complete: false,
                used: p.used,
            });
        }
        let cycle = report.cycles.last_mut().unwrap();
        cycle.end = p.time;
        cycle.used = p.used;
        cycle.complete =
            starts_in_range && closed_in_range(p, points.get(i + 1).copied(), span.end, gap);
        if !continuous {
            report.runs.push(Vec::new());
        }
        report.runs.last_mut().unwrap().push(Sample {
            time: p.time,
            remaining: 100. - p.used,
        });
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::observation::Source;
    use serde_json::{Value, json};

    const STEP: u64 = 300_000;
    fn row(n: u64, used: u64, reset: u64) -> Value {
        json!({"provider":"codex","timestampMs":n*STEP,"sampleIntervalMs":STEP,"data":{"windows":[
            {"id":"primary_window","usedPercent":used,"periodMs":WEEK,"resetAt":reset}
        ]}})
    }
    fn report(rows: &[Value], start: u64, end: u64) -> UsageReport {
        let input = Observations::parse(rows, Source::Codex, &[]);
        let meter = Meter {
            label: String::new(),
            remaining: 0.,
            id: Some("primary_window".into()),
            reset_at: Some(WEEK),
            period_ms: Some(WEEK),
        };
        usage_report(
            &input,
            &meter,
            Span {
                start: start * STEP,
                end: end * STEP,
                previous: true,
            },
            1.5,
        )
    }
    #[test]
    fn full_is_observed_once_and_partial_recovery_starts_a_run_not_a_cycle() {
        let rows = [
            row(0, 72, WEEK),
            row(1, 0, WEEK),
            row(2, 0, WEEK),
            row(3, 36, WEEK + 1000),
            row(4, 0, WEEK),
            row(5, 23, WEEK),
            row(6, 5, WEEK),
            row(7, 9, WEEK),
            row(8, 0, WEEK),
        ];
        let r = report(&rows, 1, 8);
        assert!(r.cycles.iter().all(|c| c.reset));
        assert_eq!(r.cycles.len(), 2);
        assert_eq!(r.cycles[0].used, 36.);
        assert_eq!(r.cycles[0].end, 3 * STEP);
        assert_eq!(r.cycles[1].used, 9.);
        assert_eq!(r.runs.len(), 3);
    }
    #[test]
    fn first_full_row_is_not_a_reset_and_one_reading_is_enough_for_cycle_usage() {
        let rows = [
            row(1, 0, WEEK),
            row(2, 0, WEEK),
            row(9, 40, WEEK),
            row(10, 4, WEEK + 10 * STEP),
        ];
        let r = report(&rows, 0, 11);
        assert!(!r.cycles[0].reset && r.cycles[1].reset);
        assert_eq!(r.cycles[1].start, 10 * STEP);
        assert_eq!(r.cycles[0].used, 40.);
        assert_eq!(r.cycles[1].used, 4.);
        assert_eq!(r.runs.len(), 3);
    }
    #[test]
    fn a_gap_across_reset_keeps_both_counters_at_their_last_observed_times() {
        let end = WEEK / STEP;
        let rows = [
            row(end - 10, 80, WEEK),
            row(end + 4, 4, 2 * WEEK),
            row(end + 5, 70, 2 * WEEK),
        ];
        let r = report(&rows, end - 20, end + 6);
        assert!(!r.cycles[0].reset && r.cycles[1].reset);
        assert_eq!(r.cycles[1].start, (end + 4) * STEP);
        assert_eq!(r.cycles.len(), 2);
        assert_eq!(r.cycles[0].used, 80.);
        assert_eq!(r.cycles[0].end, (end - 10) * STEP);
        assert_eq!(r.cycles[1].used, 70.);
        assert_eq!(r.runs.len(), 2);
        assert_eq!(r.runs[1][0].remaining, 96.);
        assert_eq!(r.runs[1][1].remaining, 30.);
    }

    #[test]
    fn a_clipped_cycle_keeps_its_counter_across_a_gap() {
        let rows = [row(1, 12, WEEK), row(2, 24, WEEK), row(4, 65, WEEK)];
        let r = report(&rows, 2, 5);
        assert_eq!(r.cycles.len(), 1);
        assert!(!r.cycles[0].reset);
        assert_eq!(r.cycles[0].used, 65.);
        assert_eq!(r.runs.len(), 2);
    }

    #[test]
    fn averages_each_complete_cycle_once_including_a_zero_usage_cycle() {
        let w = WEEK / STEP;
        let rows = [
            row(w - 1, 35, WEEK), // left edge cuts through this cycle
            row(w + 2, 4, WEEK * 2),
            row(2 * w - 1, 80, WEEK * 2), // interior gaps do not reduce the counter
            row(2 * w, 0, WEEK * 3),
            row(3 * w - 1, 70, WEEK * 3),
            row(3 * w + 1, 10, WEEK * 4), // still running
        ];
        let r = report(&rows, 3, 3 * w + 2);
        assert_eq!(r.average_cycle_usage(), Some(75.));
        assert_eq!(
            r.cycles.iter().map(|c| c.complete).collect::<Vec<_>>(),
            [false, true, true, false]
        );
        assert_eq!(report(&rows, w, 2 * w).average_cycle_usage(), Some(80.));
        let idle = [
            row(w - 1, 0, WEEK),
            row(w + 1, 10, 2 * WEEK),
            row(2 * w - 1, 70, 2 * WEEK),
        ];
        assert_eq!(report(&idle, 0, 2 * w).average_cycle_usage(), Some(35.));
    }

    #[test]
    fn a_lost_tail_is_unknown_unless_the_quota_was_exhausted() {
        let w = WEEK / STEP;
        let rows = [row(1, 80, WEEK), row(w + 1, 4, 2 * WEEK)];
        assert_eq!(report(&rows, 0, w + 2).average_cycle_usage(), None);
        let rows = [row(1, 100, WEEK)];
        assert_eq!(report(&rows, 0, w).average_cycle_usage(), Some(100.));
        assert_eq!(report(&rows, 0, w - 1).average_cycle_usage(), None);
    }

    #[test]
    fn early_resets_close_a_cycle_even_at_the_right_edge() {
        let rows = [
            row(1, 4, WEEK),
            row(8, 60, WEEK),
            row(10, 3, WEEK + 9 * STEP),
            row(12, 80, WEEK + 9 * STEP),
            row(13, 0, WEEK + 13 * STEP),
        ];
        let r = report(&rows, 0, 9);
        assert_eq!(r.average_cycle_usage(), Some(60.));
        assert_eq!(r.cycles.len(), 1);
        assert_eq!(r.runs.last().unwrap().last().unwrap().time, 8 * STEP);
        assert_eq!(report(&rows, 0, 13).average_cycle_usage(), Some(70.));
    }

    #[test]
    fn an_idle_deadline_slide_does_not_duplicate_the_reset() {
        let end = WEEK / STEP;
        let rows = [
            row(end - 1, 0, WEEK),
            row(end + 1, 0, 2 * WEEK),
            row(end + 2, 0, 2 * WEEK + 2 * STEP),
            row(end + 3, 4, 2 * WEEK + 3 * STEP),
        ];
        let r = report(&rows, end - 1, end + 4);
        assert!(!r.cycles[0].reset && r.cycles[1].reset);
        assert_eq!(r.cycles.len(), 2);
    }

    #[test]
    fn duplicate_timestamp_and_plan_switch_do_not_invent_a_refill() {
        let mut changed = row(3, 0, WEEK);
        changed["data"]["planType"] = json!("pro");
        let rows = [row(2, 0, WEEK), row(1, 4, WEEK), row(2, 14, WEEK), changed];
        let r = report(&rows, 1, 4);
        assert!(r.cycles.iter().all(|c| !c.reset));
        assert_eq!(r.cycles[0].used, 14.);
        assert_eq!(r.cycles[1].used, 0.);
        assert_eq!(r.runs.len(), 2);
    }
}
