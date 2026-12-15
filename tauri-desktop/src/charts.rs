//! Adapt Rust results to the existing renderer. History and credentials stay
//! on the native side. No chart action performs a provider request.
use quota_app::{Analysis, Dataset, Options};
use quota_deck_forecast::Mode;
use quota_model::history::{BalanceEvent, BreakKind};
use serde_json::{json, Value};

pub fn series(analysis: Vec<Analysis>) -> Vec<Value> {
    analysis
        .into_iter()
        .filter_map(|a| {
            let facts = &a.facts;
            let id = facts.meter.id.as_deref()?;
            let span = facts.span;
            let history = &facts.history;
            let previous = span.previous;
            let week_offset = if facts.meter.period_ms == Some(quota_model::history::WEEK) {
                facts.meter.reset_at.map(|end| end.saturating_sub(span.end) / quota_model::history::WEEK)
            } else {
                None
            };
            let balance: Vec<Vec<_>> = history
                .runs
                .iter()
                .map(|run| run.iter().map(|p| (p.time, p.remaining)).collect())
                .collect();
            let mut gaps = vec![];
            let mut resets = vec![];
            for edge in &history.breaks {
                let (a, b) = (edge.from, edge.to);
                match edge.kind {
                    BreakKind::Gap => gaps.push([(a.time, a.remaining), (b.time, b.remaining)]),
                    BreakKind::Event { event, gap } => {
                        let (kind, due) = match event {
                            BalanceEvent::Scheduled { due } => ("scheduled", Some(due)),
                            BalanceEvent::EarlyCycle => ("earlyCycle", None),
                            BalanceEvent::NewCycle => ("newCycle", None),
                            BalanceEvent::Restored => ("restored", None),
                            BalanceEvent::Rise => ("rise", None),
                        };
                        resets.push(json!({"t":b.time, "fromTime":a.time, "from":a.remaining,
                            "to":b.remaining, "kind":kind, "gap":gap, "due":due}))
                    }
                }
            }
            let daily: Vec<_> = facts
                .daily
                .iter()
                .map(|d| {
                    json!({"start": d.start_ms, "end": d.end_ms,
                "used":d.used,"rate":d.rate,"label":d.date})
                })
                .collect();
            let green = a.green;
            let projection = green.map(|line| {
                let start = span.start + (f64::from(line.from.0) * span.duration() as f64).round() as u64;
                let end = quota_deck_forecast::balance::balance_depletion_time(line,span.start,span.end).unwrap_or(span.end);
                json!({"start":start, "end":end, "remaining":f64::from(line.to.1)*100., "depleted":line.depleted})
            });
            let guide: Vec<_> = a
                .gold
                .iter()
                .flat_map(|plot| {
                    plot.guide.iter().map(move |[x, y]| {
                        let t =
                            span.start + (f64::from(*x) * span.duration() as f64).round() as u64;
                        (t, f64::from(*y) * plot.max)
                    })
                })
                .collect();
            Some(json!({
                "id":id, "start":span.start, "end":span.end, "lastWeek":previous, "weekOffset":week_offset,
                "balance":balance, "gaps":gaps, "resets":resets, "daily":daily,
                "rate":a.rates.as_ref(), "recommended":a.recommended, "backfill":facts.backfill,
                "lookbackMs":green.map(|line|line.lookback_ms),
                "projection":projection, "forecastRate": green.map(|line| line.rate_per_hour),
                "preliminary":green.is_some_and(|line| line.preliminary),
                "budget":a.gold.as_ref().and_then(|p| p.budget),
                "guide":guide,"creditTarget":a.gold.as_ref().and_then(|p|p.credit_target)
            }))
        })
        .collect()
}

// Ship both measured views from the same immutable sampling snapshot. The host
// can change one provider's axis without querying it again or dropping history.
pub fn supplier(dataset: &Dataset, now: u64, options: Options) -> Vec<Value> {
    let mut cycles = series(dataset.analyze(now, options));
    let days = series(dataset.natural_day(now, options));
    days.into_iter()
        .map(|mut day| {
            day["calendar"] = json!(true);
            day["weekOffset"] = Value::Null;
            if let Some(index) = cycles.iter().position(|c| {
                c["id"] == day["id"]
                    && c["start"].as_u64().is_some_and(|t| t <= now)
                    && c["end"].as_u64().is_some_and(|t| now < t)
            }) {
                let mut cycle = cycles.swap_remove(index);
                cycle["naturalDay"] = day;
                cycle
            } else {
                day
            }
        })
        .collect()
}

// An underscore cannot occur in an external supplier ID. Keep the native
// session fingerprint out of all return values, the follow relay and disk.
pub const AG_ID: &str = "_antigravity";
pub fn record_antigravity(
    cache: &mut quota_app::supplier::Suppliers,
    provider: &Value,
    scope: Option<&[u8; 32]>,
    interval: u64,
) -> Option<std::sync::Arc<Dataset>> {
    let Some(scope) = scope else {
        cache.remove(AG_ID);
        return None;
    };
    // A missing bucket is an explicit interruption, not merely a longer
    // polling interval. Never interpolate through it, even at gapFactor 5.
    let ids: Vec<_> = provider["data"]["windows"].as_array()?.iter()
        // A newly reported reset must not retroactively anchor old samples.
        .filter_map(|w| Some((w["id"].as_str()?, w["resetAt"].is_u64()))).collect();
    cache.record(&json!({"id":AG_ID,"revision":[scope,ids]}), provider, interval)
}

pub fn codex(
    snapshot: &Dataset,
    mode: Mode,
    weekly_offset: u8,
    now: u64,
    interval: u64,
    weighted: quota_deck_forecast::WeightedOptions,
    smooth_minutes: u16,
) -> Vec<Value> {
    series(snapshot.analyze(
        now,
        Options {
            mode,
            weighted,
            previous: false,
            weekly_offset: Some(weekly_offset),
            smooth_minutes,
            interval_minutes: interval,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use quota_model::history::WEEK;

    #[test]
    fn antigravity_four_independent_series_identity_and_resetless_fallback() {
        use chrono::{Local, TimeZone};
        let now = Local.with_ymd_and_hms(2026, 12, 15, 12, 0, 0)
            .single().unwrap().timestamp_millis() as u64;
        let ids = ["gemini_5h", "gemini_weekly", "claude_gpt_5h", "claude_gpt_weekly"];
        let mut cache = quota_app::supplier::Suppliers::default();
        let mut plots = vec![];
        for i in 0..=8 {
            let t = now - (8-i)*300_000;
            let windows: Vec<_> = ids.iter().enumerate().map(|(k,id)| {
                let period = if k % 2 == 0 {18_000_000} else {WEEK};
                json!({"id":id,"label":id,"periodMs":period,
                   "resetAt": if k == 3 {None} else {Some(now+3_600_000)},
                   "usedPercent": 10*k as u64+i})
            }).collect();
            let provider = json!({"dataAt":t, "data":{"windows":windows}});
            let scope = if i == 8 { [2;32] } else { [1;32] };
            if i == 0 {
                assert!(record_antigravity(&mut cache,&provider,None,5).is_none());
                assert!(!cache.datasets().contains_key(AG_ID));
            }
            let data = record_antigravity(&mut cache,&provider,Some(&scope),5).unwrap();
            plots = supplier(&data,now,Options::default());
            assert_eq!(plots.len(),4);
            for (k, id) in ids.iter().enumerate() {
                let series = plots.iter().find(|plot| plot["id"] == *id).unwrap();
                assert_eq!(series["calendar"] == true,k==3);
                let points = series["balance"][0].as_array().unwrap();
                assert_eq!(points.len(),if i == 8 {1} else {(i+1) as usize});
                assert_eq!(points.last().unwrap()[0],t);
                assert!((points.last().unwrap()[1].as_f64().unwrap() - (100-10*k as u64-i) as f64).abs()<0.001);
                if i == 7 { assert!(series["rate"][0][0][1].as_f64().unwrap() > 0.); }
            }
        }
        assert!(!plots.is_empty());
        assert!(!cache.datasets().contains_key("antigravity"));
        assert!(cache.datasets().contains_key(AG_ID));
        // Missing windows and both reset-mode transitions break continuity.
        for (i,reset) in [Some(now+3_600_000),None,Some(now+3_600_000)].iter().enumerate() {
            let t = now + (i as u64+1)*300_000;
            let partial = json!({"dataAt":t,"data":{"windows":[{
                "id":"gemini_5h","label":"Gemini","periodMs":18_000_000,
                "resetAt":reset,"usedPercent":12+i
            }]}});
            let short = record_antigravity(&mut cache,&partial,Some(&[2;32]),5).unwrap();
            let short = supplier(&short,t,Options::default());
            assert_eq!(short.len(),1);
            assert_eq!(short[0]["balance"][0].as_array().unwrap().len(),1);
        }
        assert!(record_antigravity(&mut cache,&json!({}),None,5).is_none());
        assert!(!cache.datasets().contains_key(AG_ID));
    }

    #[test]
    fn supplier_days_need_no_reset_and_never_imply_a_budget() {
        use chrono::{Local, TimeZone};
        let now = Local
            .with_ymd_and_hms(2026, 12, 15, 12, 0, 0)
            .unwrap()
            .timestamp_millis() as u64;
        let data = |used| {
            json!({"windows":[
                {"id":"free","label":"No cycle","usedPercent":used},
                {"id":"month","label":"Month","periodMs":30 * 86_400_000u64,"resetAt":now + WEEK,"usedPercent":used}
            ]})
        };
        let rows: Vec<_> = [(86400u64,5),(5400,4),(5100,5),(4800,6),(4500,7),(4200,8),(3900,9),(3600,10),(3300,11),(3000,12),(2700,1),(300,3),(0,4)]
            .into_iter().map(|(ago, used)| json!({"timestampMs":now-ago*1000,"sampleIntervalMs":300000,"data":data(used)})).collect();
        let dataset = Dataset::custom(&json!({"dataAt":now,"data":data(4)}), &rows);
        let out = supplier(&dataset, now, Default::default());
        let day = &out[0];
        assert_eq!(day["calendar"], true);
        assert_eq!(
            day["start"],
            Local
                .with_ymd_and_hms(2026, 12, 15, 0, 0, 0)
                .unwrap()
                .timestamp_millis()
        );
        assert_eq!(
            day["end"],
            Local
                .with_ymd_and_hms(2026, 12, 16, 0, 0, 0)
                .unwrap()
                .timestamp_millis()
        );
        assert_eq!(
            day["balance"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r.as_array().unwrap().len())
                .collect::<Vec<_>>(),
            vec![9, 1, 2]
        );
        assert!(!day["rate"].as_array().unwrap().is_empty());
        assert_eq!(day["resets"], json!([]));
        for key in [
            "backfill",
            "projection",
            "recommended",
            "budget",
            "weekOffset",
        ] {
            assert!(day[key].is_null());
        }
        assert_eq!(out[1]["end"], now + WEEK);
        assert_eq!(out[1]["naturalDay"]["balance"], day["balance"]);
        let tomorrow = supplier(&dataset, now + 86_400_000, Default::default());
        assert_eq!(tomorrow[0]["balance"], json!([]));
    }

    #[test]
    fn cycle_boundary_uses_previous_reading_only_for_the_marker() {
        let start = 1_800_000_000_000u64;
        let data = |reset, used| {
            json!({"windows":[{"id":"secondary_window","label":"Week",
            "periodMs":WEEK,"resetAt":reset,"usedPercent":used}]})
        };
        let now = start + 60_000;
        let current = data(start + WEEK, 15);
        let snapshot = json!({"providers":{"codex":{"dataAt":now,"data":current}},"history":[
            {"provider":"codex","timestampMs":start-60_000,"sampleIntervalMs":300_000,
             "data":data(start,10)},
            {"provider":"codex","timestampMs":now,"sampleIntervalMs":300_000,"data":current}
        ]});
        let charts = codex(
            &Dataset::codex(&snapshot),
            Mode::Off,
            0,
            now,
            5,
            Default::default(),
            20,
        );
        assert_eq!(charts[0]["balance"], json!([[[now, 85.0]]]));
        assert_eq!(
            charts[0]["resets"],
            json!([{"fromTime":start-60_000,"t":now,
            "from":90.0,"to":85.0,"kind":"scheduled","due":start,"gap":false}])
        );
        assert_eq!(charts[0]["gaps"], json!([]));
    }

    #[test]
    fn weeks_page_back_from_reset_without_moving_the_short_window() {
        let reset = 1_800_000_000_000u64;
        let now = reset - 86_400_000;
        let weekly = |end: u64| json!({
            "id":"week","label":"Week","periodMs":WEEK,"resetAt":end,"usedPercent":35
        });
        let current = json!({"windows":[weekly(reset), {
            "id":"short","label":"5h","periodMs":18_000_000,"resetAt":now+60_000,"usedPercent":10
        }]});
        let rows: Vec<_> = (0..=2).map(|n| {
            let end = reset - n * WEEK;
            json!({"provider":"codex", "timestampMs":end-WEEK, "sampleIntervalMs":300_000,
                "data":{"windows":[weekly(end)]}})
        }).collect();
        let input = Dataset::codex(&json!({
            "providers":{"codex":{"dataAt":now,"data":current}}, "history":rows
        }));
        assert_eq!(input.weekly_depth(), 2);
        for n in [0u8, 1, 2, 1, 0] {
            let charts = codex(&input, Mode::Off, n, now, 5, Default::default(), 20);
            let start = reset - (u64::from(n) + 1) * WEEK;
            assert_eq!(charts[0]["start"], start);
            assert_eq!(charts[0]["end"], start + WEEK);
            assert_eq!(charts[0]["weekOffset"], n);
            assert_eq!(charts[0]["lastWeek"], n > 0);
            assert_eq!(charts[0]["balance"], json!([[[start,65.0]]]));
            // A previous observation can mark a reset at this page's left
            // edge, but must not duplicate data or leak into the prior week.
            if n < 2 {
                assert_eq!(charts[0]["resets"].as_array().unwrap().len(), 1);
                assert_eq!(charts[0]["resets"][0]["kind"], "scheduled");
                assert_eq!(charts[0]["resets"][0]["t"], start);
                assert_eq!(charts[0]["resets"][0]["gap"], true);
            } else {
                assert_eq!(charts[0]["resets"], json!([]));
            }
            assert_eq!(charts[1]["end"], now + 60_000);
            assert_eq!(charts[1]["lastWeek"], false);
            assert!(charts[1]["weekOffset"].is_null());
        }
    }

    #[test]
    fn shared_rates_daily_usage_and_guides_are_independent() {
        let now = 1_800_000_000_000u64;
        let data = |i: u64| {
            json!({"windows":[{"id":"secondary_window","label":"Week",
            "periodMs":WEEK,"resetAt":now+86_400_000,"usedPercent":10.+i as f64/4.}]})
        };
        let history: Vec<_> = (0..=48)
            .map(|i| {
                json!({"provider":"codex",
            "timestampMs":now-(48-i)*300_000,"sampleIntervalMs":300_000,"data":data(i)})
            })
            .collect();
        let snapshot =
            json!({"providers":{"codex":{"dataAt":now,"data":data(48)}},"history":history});
        let dataset = Dataset::codex(&snapshot);
        let current = codex(
            &dataset,
            Mode::Advanced,
            0,
            now,
            5,
            Default::default(),
            20,
        );
        let chart = &current[0];
        assert_eq!(chart["preliminary"], true);
        let projection = &chart["projection"];
        assert!(projection["start"].as_u64().unwrap().abs_diff(now) < 100);
        assert_eq!(projection["depleted"], false);
        assert!((projection["remaining"].as_f64().unwrap() - 6.).abs() < 0.001);
        assert_eq!(chart["lookbackMs"], 14_400_000);
        assert_eq!(chart["rate"][0][0][1], 3.);
        assert!(!chart["daily"].as_array().unwrap().is_empty());
        assert!(
            chart["guide"].as_array().unwrap().len() > 2,
            "four hours of valid use fit the advanced profile"
        );
        let off = codex(&dataset, Mode::Off, 0, now, 5, Default::default(), 20);
        assert_eq!(off[0]["guide"], json!([]));
        assert_eq!(off[0]["rate"], chart["rate"]);
        assert_eq!(off[0]["forecastRate"], chart["forecastRate"]);
        let prior = codex(
            &dataset,
            Mode::Adaptive,
            1,
            now,
            5,
            Default::default(),
            20,
        );
        assert_eq!(prior[0]["lastWeek"], true);
        assert_eq!(prior[0]["balance"], json!([]));
        assert!(prior[0]["forecastRate"].is_null());
        assert_eq!(prior[0]["guide"], json!([]));
        let extra = series(
            Dataset::custom(
                &json!({"data":data(48)}),
                snapshot["history"].as_array().unwrap(),
            )
            .analyze(
                now,
                Options {
                    smooth_minutes: 20,
                    ..Default::default()
                },
            ),
        );
        assert_eq!(extra[0]["rate"], chart["rate"]);
        assert!(extra[0]["forecastRate"].is_null());
        assert!(extra[0]["recommended"][0].is_number());
        assert!(extra[0]["guide"].as_array().unwrap().is_empty());
    }
}
