//! A report only sums measured declines inside continuous runs. Recovery
//! timestamps are the first observations of a change, not a guessed reset.
use crate::{
    Meter,
    history::{Sample, Span, WEEK},
    observation::{Observation, Observations},
};

#[derive(Default)]
pub struct UsageReport {
    pub runs: Vec<Vec<Sample>>,
    pub events: Vec<Recovery>,
    pub cycles: Vec<Cycle>,
}

pub struct Cycle {
    pub start: u64,
    pub end: u64,
    /// A single point does not establish zero consumption.
    pub used: Option<f64>,
    pub partial: bool,
}

pub struct Recovery {
    pub at: u64,
    pub kind: RecoveryKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryKind {
    Full,
    Inferred,
    Increase,
}

impl RecoveryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Inferred => "inferred",
            Self::Increase => "increase",
        }
    }
}

fn change(a: &Observation, b: &Observation) -> Option<RecoveryKind> {
    if b.used == 0. {
        // Some idle windows keep moving their reset time while fully available.
        return (a.used > 0.).then_some(RecoveryKind::Full);
    }
    let moved = b.reset.abs_diff(a.reset) > 1_000;
    if moved && (a.reset <= b.time + 1_000 || b.reset.saturating_sub(b.period) + 1_000 >= a.time) {
        return Some(RecoveryKind::Inferred);
    }
    (b.used < a.used).then_some(RecoveryKind::Increase)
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
    let mut points: Vec<_> = input
        .iter()
        .filter(|p| p.id == id && (p.time < span.end || (!span.previous && p.time == span.end)))
        .collect();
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
    let mut prev = first.checked_sub(1).map(|i| points[i]);
    for &p in &points[first..] {
        let prior = prev.replace(p);
        if p.period != period {
            continue;
        }
        // A slot can switch periods with the plan. Never join its two sides.
        let same = prior.filter(|q| q.period == period && q.plan == p.plan);
        let event = same.and_then(|q| change(q, p));
        if let Some(kind) = event {
            report.events.push(Recovery { at: p.time, kind });
        }
        let adjacent = same.is_some_and(|q| {
            q.time >= span.start
                && q.valid_interval
                && p.valid_interval
                && p.time - q.time <= (p.interval as f64 * gap) as u64
        });
        let continuous =
            adjacent && event.is_none() && same.is_some_and(|q| p.reset.abs_diff(q.reset) <= 1_000);
        let boundary =
            same.is_none() || matches!(event, Some(RecoveryKind::Full | RecoveryKind::Inferred));
        if boundary || report.cycles.is_empty() {
            if let Some(last) = report.cycles.last_mut() {
                last.partial |= !adjacent || event != Some(RecoveryKind::Full);
                if adjacent {
                    last.end = p.time;
                }
            }
            report.cycles.push(Cycle {
                start: p.time,
                end: p.time,
                used: None,
                partial: p.used != 0.,
            });
        }
        let cycle = report.cycles.last_mut().unwrap();
        cycle.end = p.time;
        if continuous {
            let old = same.unwrap();
            *cycle.used.get_or_insert(0.) += p.used - old.used;
        } else {
            if !boundary && cycle.start != p.time {
                cycle.partial = true;
            }
            report.runs.push(Vec::new());
        }
        report.runs.last_mut().unwrap().push(Sample {
            time: p.time,
            remaining: 100. - p.used,
        });
    }
    if let Some(last) = report.cycles.last_mut() {
        // No observation of the next boundary in this range.
        last.partial = true;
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
        assert_eq!(
            r.events
                .iter()
                .map(|e| (e.at, e.kind.as_str()))
                .collect::<Vec<_>>(),
            [(STEP, "full"), (4 * STEP, "full"), (6 * STEP, "increase")]
        );
        assert_eq!(r.cycles.len(), 2);
        assert_eq!(r.cycles[0].used, Some(36.));
        assert!(!r.cycles[0].partial);
        assert_eq!(r.cycles[1].used, Some(27.));
        assert!(r.cycles[1].partial);
        assert_eq!(r.runs.len(), 3);
    }
    #[test]
    fn first_full_row_is_not_a_recovery_and_missing_usage_is_not_zero() {
        let rows = [
            row(1, 0, WEEK),
            row(2, 0, WEEK),
            row(9, 40, WEEK),
            row(10, 4, WEEK + 10 * STEP),
        ];
        let r = report(&rows, 0, 11);
        assert_eq!(r.events.len(), 1);
        assert_eq!(r.events[0].kind, RecoveryKind::Inferred);
        assert_eq!(r.events[0].at, 10 * STEP);
        assert_eq!(r.cycles[0].used, Some(0.));
        assert!(r.cycles[0].partial);
        assert!(r.cycles[1].used.is_none());
        assert_eq!(r.runs.len(), 3);
    }
    #[test]
    fn duplicate_timestamp_and_plan_switch_do_not_invent_a_refill() {
        let mut changed = row(3, 0, WEEK);
        changed["data"]["planType"] = json!("pro");
        let rows = [row(2, 0, WEEK), row(1, 4, WEEK), row(2, 14, WEEK), changed];
        let r = report(&rows, 1, 4);
        assert!(r.events.is_empty());
        assert_eq!(r.cycles[0].used, Some(10.));
        assert!(r.cycles[1].used.is_none());
        assert_eq!(r.runs.len(), 2);
    }
}
