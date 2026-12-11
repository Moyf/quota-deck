//! Native UI adapter for the shared Rust predictor.
pub use quota_deck_forecast::{Mode, RatePlot, calculate};

#[cfg(windows)]
pub trait ModeLabel {
    fn label(self) -> &'static str;
}
#[cfg(windows)]
impl ModeLabel for Mode {
    fn label(self) -> &'static str {
        match self {
            Self::Off => "关闭预测",
            Self::Simple => "简单预测",
            Self::Daily => "均分预测",
            Self::Complex => "复杂预测",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model;
    const NOW: u64 = 1_800_000_000_000;

    #[test]
    fn four_modes_preserve_the_scope_of_prediction() {
        assert_eq!(Mode::default(), Mode::Simple);
        let demo = model::demo(NOW);
        for mode in Mode::ALL {
            let plots = calculate(&demo, mode, NOW).expect("synthetic model");
            let week = plots.iter().find(|p| p.id == "secondary_window").unwrap();
            assert!(week.max >= 1.0);
            assert_eq!(week.guide.is_empty(), mode == Mode::Off);
            if mode != Mode::Off {
                assert!(week.guide.len() >= 2);
                assert!((week.total - 44.).abs() < 1e-8);
            }
        }
    }

    #[test]
    fn no_projected_guide_past_reset_and_no_history_no_prediction() {
        let mut demo = model::demo(NOW);
        let p = calculate(&demo, Mode::Complex, NOW + 25 * 3_600_000).unwrap();
        assert!(p.iter().all(|p| p.guide.is_empty()));
        demo["history"] = serde_json::json!([]);
        let p = calculate(&demo, Mode::Simple, NOW).unwrap();
        assert!(p.iter().all(|p| p.guide.is_empty()));
    }

    #[test]
    fn daily_peaks_track_local_time_and_preserve_remaining_mass() {
        use serde_json::json;
        const H: u64 = 3_600_000;
        let mut demo = model::demo(NOW);
        let mut used = 10.0;
        // Three completed quiet days with a single consumption burst every 24h.
        let rows: Vec<_> = (0..96u64)
            .map(|i| {
                if i % 24 == 5 {
                    used += 5.;
                }
                json!({"provider":"codex","timestampMs":NOW-(96-i)*H, "sampleIntervalMs":H,
                "data":{"planType":"plus","windows":[{"id":"secondary_window","periodMs":168*H,
                "resetAt":NOW+24*H,"usedPercent":used}]}})
            })
            .collect();
        demo["history"] = json!(rows);
        for mode in [Mode::Daily, Mode::Complex] {
            let plots = calculate(&demo, mode, NOW).unwrap();
            let week = plots.iter().find(|p| p.id == "secondary_window").unwrap();
            assert!(week.guide.len() > 2);
            assert!(week.guide.iter().any(|p| p[1] > week.guide[0][1] * 2.));
            assert!((week.total - (100. - used)).abs() < 1e-8);
        }
        // Plan changes must not learn the earlier plan's peak.
        demo["providers"]["codex"]["data"]["planType"] = json!("pro");
        let plots = calculate(&demo, Mode::Complex, NOW).unwrap();
        assert_eq!(
            plots
                .iter()
                .find(|p| p.id == "secondary_window")
                .unwrap()
                .guide
                .len(),
            2
        );
    }
}
