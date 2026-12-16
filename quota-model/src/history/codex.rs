//! Retrospective chart boundaries, independent of measured usage and live timers.
use super::{BalanceEvent, Break, BreakKind, Sample, Span, sample};
use crate::observation::{Observation, Observations};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CycleMarker {
    Started { at: u64 },
    Ended { at: u64 },
}

impl CycleMarker {
    pub fn time(self) -> u64 {
        match self {
            Self::Started { at } | Self::Ended { at } => at,
        }
    }
}

#[derive(Default)]
pub struct CodexBalance {
    pub runs: Vec<Vec<Sample>>,
    pub breaks: Vec<Break>,
    pub cycles: Vec<CycleMarker>,
}

fn same_scope(a: &Observation, b: &Observation) -> bool {
    a.plan == b.plan && a.period == b.period
}

// Reuse the existing #30 deadline-comparison tolerance for corroboration.
// Poll cadence is only used to distinguish gaps in the measured line.
const DEADLINE_TOLERANCE_MS: u64 = 1_000;

#[derive(Default)]
struct Boundaries {
    cycles: Vec<(u64, CycleMarker)>,
    // Incoming sample indices, not synthetic measurements.
    splits: Vec<usize>,
    early_recoveries: Vec<usize>,
}

fn confirm(points: &[&Observation]) -> Boundaries {
    let mut result = Boundaries::default();
    let mut active: Option<&Observation> = None;
    let mut candidate: Option<&Observation> = None;
    let mut has_usage = false;
    let mut scope_start = 0;
    let mut recovery: Option<(&Observation, usize)> = None;
    for (i, &p) in points.iter().enumerate() {
        let previous = i.checked_sub(1).map(|j| points[j]);
        if previous.is_some_and(|old| !same_scope(old, p)) {
            scope_start = i;
            active = None;
            candidate = None;
            recovery = None;
        }
        if let (Some(old), Some(window)) = (previous, active) {
            if same_scope(old, p) && p.time < window.reset && old.used > 0. && p.used == 0. {
                recovery = Some((old, i));
            }
        }
        if active.is_some_and(|old| p.reset.abs_diff(old.reset) <= DEADLINE_TOLERANCE_MS) {
            candidate = None;
            if p.used > 0. {
                recovery = None;
            }
            continue;
        }
        let Some(first) =
            candidate.filter(|old| p.reset.abs_diff(old.reset) <= DEADLINE_TOLERANCE_MS)
        else {
            candidate = Some(p);
            has_usage = p.used > 0.;
            continue;
        };
        has_usage |= p.used > 0.;
        // Two different queries, and evidence that this is an active window,
        // not two idle snapshots that happen to carry the same deadline.
        if p.time <= first.time || !has_usage {
            continue;
        }
        let Some(start) = first.reset.checked_sub(first.period) else {
            continue;
        };
        if start > p.time || (scope_start > 0 && start < points[scope_start - 1].time) {
            continue;
        }
        if let Some(old) = active {
            if start >= old.reset
                || (old.reset - start <= DEADLINE_TOLERANCE_MS && p.time >= old.reset)
            {
                result
                    .cycles
                    .push((p.period, CycleMarker::Ended { at: old.reset }));
            } else if let Some((_, changed_at)) = recovery.filter(|(last_used, changed_at)| {
                last_used.time <= start
                    && points[*changed_at].time <= first.time
                    && first.reset > old.reset.saturating_add(DEADLINE_TOLERANCE_MS)
            }) {
                result.early_recoveries.push(changed_at);
            } else {
                // A changed estimate inside an active window is not a new window.
                continue;
            }
        }
        result
            .cycles
            .push((p.period, CycleMarker::Started { at: start }));
        let observed_split = points.partition_point(|row| row.time < start);
        if observed_split > 0
            && observed_split <= i
            && same_scope(points[observed_split - 1], points[observed_split])
        {
            result.splits.push(observed_split);
        }
        active = Some(first);
        candidate = None;
        recovery = None;
    }
    result.splits.sort_unstable();
    result.early_recoveries.sort_unstable();
    result
}

pub(super) fn balance(
    input: &Observations,
    id: &str,
    period: u64,
    span: Span,
    gap_factor: f64,
) -> CodexBalance {
    let mut points: Vec<_> = input.iter().filter(|p| p.id == id).collect();
    points.sort_by_key(|p| p.time);
    // A duplicate timestamp is not an independent query.
    points.dedup_by_key(|p| p.time);
    let boundaries = confirm(&points);
    let mut normal_ends: Vec<_> = boundaries
        .cycles
        .iter()
        .filter_map(|&(len, marker)| match marker {
            CycleMarker::Ended { at } if len == period => Some(at),
            _ => None,
        })
        .collect();
    normal_ends.sort_unstable();
    let mut out = CodexBalance {
        cycles: boundaries
            .cycles
            .into_iter()
            .filter_map(|(event_period, event)| {
                let time = event.time();
                (event_period == period && time >= span.start && time <= span.end).then_some(event)
            })
            .collect(),
        ..Default::default()
    };
    let mut previous: Option<(usize, &Observation)> = None;
    for (i, &p) in points.iter().enumerate() {
        if p.time < span.start {
            continue;
        }
        if p.time > span.end || (span.previous && p.time == span.end) {
            break;
        }
        if p.period != period {
            previous = None;
            continue;
        }
        let mut connect = false;
        if let Some((j, old)) = previous.filter(|(_, old)| same_scope(old, p)) {
            let limit = (p.interval as f64 * gap_factor.clamp(1., 5.)) as u64;
            let gap =
                i != j + 1 || !p.valid_interval || !old.valid_interval || p.time - old.time > limit;
            let crossed = old.time <= old.reset && p.time >= old.reset;
            let split = boundaries.splits.binary_search(&i).is_ok();
            connect = !gap && !crossed && !split && p.used >= old.used;
            let kind = if p.used < old.used {
                let event = if boundaries.early_recoveries.binary_search(&i).is_ok() {
                    BalanceEvent::InCycleReset
                } else if !gap && !crossed && p.used == 0. {
                    BalanceEvent::Restored
                } else {
                    BalanceEvent::Rise
                };
                // Natural quota replenishment is already shown at the confirmed boundary.
                let ended = normal_ends.partition_point(|due| *due < old.time);
                let normal = normal_ends.get(ended).is_some_and(|due| *due <= p.time);
                if normal {
                    gap.then_some(BreakKind::Gap)
                } else {
                    Some(BreakKind::Event { event, gap })
                }
            } else {
                gap.then_some(BreakKind::Gap)
            };
            if let Some(kind) = kind {
                out.breaks.push(Break {
                    from: sample(old),
                    to: sample(p),
                    kind,
                });
            }
        }
        if !connect {
            out.runs.push(Vec::new());
        }
        out.runs.last_mut().unwrap().push(sample(p));
        previous = Some((i, p));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::WEEK;
    use serde_json::json;
    const MIN: u64 = 60_000;
    const SHORT: u64 = 300 * MIN;

    fn chart(rows: &[(u64, u64, u64)], period: u64, span_start: u64) -> CodexBalance {
        let values: Vec<_> = rows
            .iter()
            .map(|&(time, reset, used)| {
                json!({
                    "provider":"codex", "timestampMs":time, "sampleIntervalMs":5*MIN,
                    "data":{"planType":"plus","windows":[{"id":"win","label":"Window",
                        "periodMs":period,"resetAt":reset,"usedPercent":used}]}
                })
            })
            .collect();
        let meter = crate::meters(&values.last().unwrap()["data"])
            .next()
            .unwrap();
        super::super::series_in(
            &values,
            &meter,
            true,
            Span {
                start: span_start,
                end: meter.reset_at.unwrap(),
                previous: false,
            },
        )
        .codex_balance
        .unwrap()
    }

    #[test]
    fn weekly_recovery_is_not_a_series_of_new_windows() {
        let zero = WEEK * 2;
        let old = zero + 4 * 24 * 60 * MIN;
        let start = zero + 18 * MIN + 13_000;
        let mut rows = vec![
            (zero - 5 * MIN, old, 48),
            (zero, old, 51),
            (zero + 5 * MIN, zero + 5 * MIN + WEEK, 0),
            (zero + 10 * MIN, zero + 10 * MIN + WEEK, 0),
            (zero + 15 * MIN, zero + 15 * MIN + WEEK, 0),
            (zero + 20 * MIN, start + WEEK, 0),
            (zero + 25 * MIN, start + WEEK, 0),
        ];
        let idle = chart(&rows, WEEK, zero - MIN);
        assert!(idle.cycles.is_empty());
        assert_eq!(idle.breaks.len(), 1);
        assert!(matches!(
            idle.breaks[0].kind,
            BreakKind::Event {
                event: BalanceEvent::Restored,
                ..
            }
        ));
        rows.push((zero + 30 * MIN, start + WEEK, 4));
        let confirmed = chart(&rows, WEEK, zero - MIN);
        assert_eq!(confirmed.cycles, [CycleMarker::Started { at: start }]);
        assert_eq!(confirmed.breaks.len(), 1);
        assert!(matches!(
            confirmed.breaks[0].kind,
            BreakKind::Event {
                event: BalanceEvent::InCycleReset,
                ..
            }
        ));
        assert_eq!(confirmed.runs.len(), 3);
        assert!(confirmed.runs.iter().flatten().all(|p| p.time != start));
    }

    #[test]
    fn natural_end_and_backdated_start_survive_a_sampling_gap() {
        let due = 2 * SHORT;
        let start = due + 8 * MIN;
        let rows = [
            (due - 11 * MIN, due, 48),
            (due - 6 * MIN, due, 51),
            (due + 11 * MIN, start + SHORT, 0),
            (due + 16 * MIN, start + SHORT, 4),
        ];
        let pending = chart(&rows[..3], SHORT, due - 12 * MIN);
        assert!(pending.cycles.iter().all(|m| m.time() < due));
        let displayed = chart(&rows, SHORT, due - 12 * MIN);
        assert_eq!(
            displayed.cycles,
            [
                CycleMarker::Ended { at: due },
                CycleMarker::Started { at: start }
            ]
        );
        assert!(matches!(displayed.breaks[0].kind, BreakKind::Gap));
        assert_eq!(displayed.runs.len(), 2);
        let clipped = chart(&rows, SHORT, due + 5 * MIN);
        assert_eq!(clipped.cycles, [CycleMarker::Started { at: start }]);
        assert_eq!(clipped.runs[0][0].time, due + 11 * MIN);
    }

    #[test]
    fn two_seconds_of_deadline_movement_do_not_break_a_full_balance_line() {
        let at = WEEK * 2;
        let rows = [(at, at + WEEK, 0), (at + 5 * MIN, at + WEEK + 2_000, 0)];
        let displayed = chart(&rows, WEEK, at);
        assert_eq!(displayed.runs.len(), 1);
        assert_eq!(displayed.runs[0].len(), 2);
        assert!(displayed.breaks.is_empty() && displayed.cycles.is_empty());
    }

    #[test]
    fn stable_deadline_without_usage_is_not_confirmation() {
        let start = WEEK * 2;
        let rows = [(start, start + WEEK, 0), (start + 5 * MIN, start + WEEK, 0)];
        assert!(chart(&rows, WEEK, start).cycles.is_empty());
    }
}
