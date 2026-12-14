use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::provider::Segment;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimingRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TimingOp {
    Move,
    TrimStart,
    TrimEnd,
    JoinEdge,
    BatchShift,
    AlignToPlayhead,
    BoundaryAdjust,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimingChange {
    pub target_id: String,
    pub target_kind: String,
    pub source_ids: Vec<String>,
    pub op: TimingOp,
    pub before: TimingRange,
    pub after: TimingRange,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimingRecord {
    pub schema_version: u32,
    pub project_id: Uuid,
    pub parent_revision: Uuid,
    pub source_revision: Uuid,
    pub request_id: Uuid,
    pub changes: Vec<TimingChange>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Correction {
    pub schema_version: u32,
    pub entries: Vec<Entry>,
    pub review_groups: Vec<ReviewGroup>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    pub id: String,
    pub text: String,
    pub source_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_group_id: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewGroup {
    pub id: String,
    pub member_ids: Vec<String>,
    pub start_ms: u64,
    pub end_ms: u64,
    pub boundaries: Vec<Boundary>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Boundary {
    pub suggested_ms: u64,
    pub ready: bool,
}

impl From<&Segment> for Entry {
    fn from(segment: &Segment) -> Self {
        Self {
            id: segment.id.clone(),
            text: segment.text.clone(),
            source_ids: vec![segment.id.clone()],
            start_ms: Some(segment.start_ms),
            end_ms: Some(segment.end_ms),
            review_group_id: None,
        }
    }
}

impl Entry {
    pub fn timed(&self) -> Option<Segment> {
        Some(Segment {
            id: self.id.clone(),
            text: self.text.clone(),
            start_ms: self.start_ms?,
            end_ms: self.end_ms?,
        })
    }
}

fn root(parents: &mut [usize], mut index: usize) -> usize {
    while parents[index] != index {
        parents[index] = parents[parents[index]];
        index = parents[index];
    }
    index
}

fn extend_range(regions: &mut HashMap<usize, (u64, u64)>, id: usize, start: u64, end: u64) {
    regions
        .entry(id)
        .and_modify(|range| {
            range.0 = range.0.min(start);
            range.1 = range.1.max(end);
        })
        .or_insert((start, end));
}

struct TimelineUnit<'a> {
    id: &'a str,
    source_indices: Vec<usize>,
    start_ms: u64,
    end_ms: u64,
}

fn collect_units<'a>(
    correction: &'a Correction,
    sources: &HashMap<&str, usize>,
) -> Result<Vec<TimelineUnit<'a>>, String> {
    let review_by_id: HashMap<&str, &ReviewGroup> = correction
        .review_groups
        .iter()
        .map(|g| (g.id.as_str(), g))
        .collect();
    let mut emitted_groups = HashSet::new();
    let mut units = Vec::new();
    for entry in &correction.entries {
        if let Some(group_id) = entry.review_group_id.as_deref() {
            if !emitted_groups.insert(group_id) {
                continue;
            }
            let group = review_by_id
                .get(group_id)
                .ok_or_else(|| "字幕缺少有效待复核组".to_string())?;
            let mut src_set: Vec<usize> = correction
                .entries
                .iter()
                .filter(|e| e.review_group_id.as_deref() == Some(group_id))
                .flat_map(|e| e.source_ids.iter())
                .map(|id| sources.get(id.as_str()).copied())
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| "待复核组来源无效".to_string())?;
            src_set.sort_unstable();
            src_set.dedup();
            units.push(TimelineUnit {
                id: group.id.as_str(),
                source_indices: src_set,
                start_ms: group.start_ms,
                end_ms: group.end_ms,
            });
        } else {
            let src_set: Vec<usize> = entry
                .source_ids
                .iter()
                .map(|id| sources.get(id.as_str()).copied())
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| "字幕来源无效".to_string())?;
            units.push(TimelineUnit {
                id: entry.id.as_str(),
                source_indices: src_set,
                start_ms: entry.start_ms.ok_or_else(|| "字幕缺少开始时间".to_string())?,
                end_ms: entry.end_ms.ok_or_else(|| "字幕缺少结束时间".to_string())?,
            });
        }
    }
    Ok(units)
}

impl Correction {
    pub fn from_segments(source: &[Segment]) -> Self {
        Self {
            schema_version: 2,
            entries: source.iter().map(Entry::from).collect(),
            review_groups: Vec::new(),
        }
    }

    #[cfg(test)]
    pub fn validate(&self, source: &[Segment], duration: u64) -> Result<(), String> {
        let baseline = Self::from_segments(source);
        self.validate_against_baseline(source, &baseline, duration, None)
    }

    pub fn validate_against_baseline(
        &self,
        source: &[Segment],
        baseline: &Correction,
        duration: u64,
        timing_changes: Option<&[TimingChange]>,
    ) -> Result<(), String> {
        if self.schema_version != 2 || self.entries.is_empty() != source.is_empty() {
            return Err("不支持的校订格式或空字幕稿".into());
        }
        let sources: HashMap<_, _> = source
            .iter()
            .enumerate()
            .map(|(index, segment)| (segment.id.as_str(), index))
            .collect();
        let mut positions = HashMap::new();
        let mut referenced = HashSet::new();
        let mut previous_source = None;
        for (index, entry) in self.entries.iter().enumerate() {
            let provenance = entry
                .source_ids
                .iter()
                .map(|id| sources.get(id.as_str()).copied())
                .collect::<Option<Vec<_>>>();
            let Some(provenance) =
                provenance.filter(|ids| !ids.is_empty() && ids.windows(2).all(|w| w[0] < w[1]))
            else {
                return Err(format!("第 {} 条字幕来源无效", index + 1));
            };
            if previous_source.is_some_and(|value| value > provenance[0]) {
                return Err(format!("第 {} 条字幕来源顺序无效", index + 1));
            }
            previous_source = Some(provenance[0]);
            referenced.extend(provenance);

            if entry.id.is_empty()
                || entry.id.len() > 256
                || positions.insert(entry.id.as_str(), index).is_some()
            {
                return Err(format!("第 {} 条字幕 ID 无效", index + 1));
            }
            match (entry.start_ms, entry.end_ms, &entry.review_group_id) {
                (Some(start), Some(end), None) if start < end && end <= duration => {}
                (None, None, Some(_)) => {}
                _ => return Err(format!("第 {} 条字幕时间无效", index + 1)),
            }
        }
        if referenced.len() != source.len() {
            return Err("字幕稿缺少原文来源".into());
        }
        let mut groups = HashSet::new();
        let mut members = HashSet::new();
        for group in &self.review_groups {
            let indexes = group
                .member_ids
                .iter()
                .map(|id| positions.get(id.as_str()).copied())
                .collect::<Option<Vec<_>>>();
            if group.id.is_empty()
                || !groups.insert(group.id.as_str())
                || group.start_ms >= group.end_ms
                || group.end_ms > duration
                || group.member_ids.len() < 2
                || group.boundaries.len() + 1 != group.member_ids.len()
                || !indexes.is_some_and(|ids| {
                    ids.windows(2).all(|w| w[0] + 1 == w[1])
                        && ids.iter().all(|index| {
                            self.entries[*index].review_group_id.as_deref()
                                == Some(group.id.as_str())
                        })
                })
                || !group
                    .member_ids
                    .iter()
                    .all(|id| members.insert(id.as_str()))
            {
                return Err("待复核组无效".into());
            }
            let mut previous = group.start_ms;
            for boundary in &group.boundaries {
                if boundary.ready {
                    if boundary.suggested_ms <= previous || boundary.suggested_ms >= group.end_ms {
                        return Err("已认可的断点无效".into());
                    }
                    previous = boundary.suggested_ms;
                } else if !(group.start_ms..=group.end_ms).contains(&boundary.suggested_ms) {
                    return Err("建议断点超出复核范围".into());
                }
            }
        }
        if self
            .entries
            .iter()
            .any(|entry| entry.review_group_id.is_some() && !members.contains(entry.id.as_str()))
        {
            return Err("字幕缺少有效待复核组".into());
        }

        let base_units = collect_units(baseline, &sources)?;
        let edited_units = collect_units(self, &sources)?;

        let mut parents: Vec<_> = (0..source.len()).collect();
        for unit in base_units.iter().chain(edited_units.iter()) {
            let pivot = unit.source_indices[0];
            for &src in &unit.source_indices {
                let origin = root(&mut parents, src);
                let group = root(&mut parents, pivot);
                parents[origin] = group;
            }
        }

        let mut baseline_ranges = HashMap::new();
        for unit in &base_units {
            extend_range(
                &mut baseline_ranges,
                root(&mut parents, unit.source_indices[0]),
                unit.start_ms,
                unit.end_ms,
            );
        }
        let mut edited_ranges = HashMap::new();
        for unit in &edited_units {
            extend_range(
                &mut edited_ranges,
                root(&mut parents, unit.source_indices[0]),
                unit.start_ms,
                unit.end_ms,
            );
        }

        let changes = timing_changes.unwrap_or(&[]);
        if changes.is_empty() {
            if baseline_ranges != edited_ranges {
                return Err("校订改变了原文时间范围的外沿".into());
            }
            return Ok(());
        }

        // Enforce ordering and no-new-overlap invariant on edited_units relative to baseline.
        let mut base_by_source: HashMap<usize, Vec<usize>> = HashMap::new();
        for (bi, unit) in base_units.iter().enumerate() {
            for &src in &unit.source_indices {
                base_by_source.entry(src).or_default().push(bi);
            }
        }
        for pair in edited_units.windows(2) {
            let (prev, curr) = (&pair[0], &pair[1]);
            if prev.start_ms > curr.start_ms {
                return Err("字幕时间不能跨越或倒序排列".into());
            }
            if prev.end_ms > curr.start_ms {
                let new_overlap = prev.end_ms - curr.start_ms;
                let mut old_overlap = 0u64;
                let mut had_containment = false;
                for &s_prev in &prev.source_indices {
                    if let Some(prev_bases) = base_by_source.get(&s_prev) {
                        for &bi in prev_bases {
                            for &s_curr in &curr.source_indices {
                                if let Some(curr_bases) = base_by_source.get(&s_curr) {
                                    for &bj in curr_bases {
                                        if bi < bj {
                                            let ov = base_units[bi]
                                                .end_ms
                                                .saturating_sub(base_units[bj].start_ms);
                                            old_overlap = old_overlap.max(ov);
                                            if base_units[bi].end_ms > base_units[bj].end_ms {
                                                had_containment = true;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if new_overlap > old_overlap {
                    return Err("手动校时不能新增字幕重叠".into());
                }
                if prev.end_ms > curr.end_ms && !had_containment {
                    return Err("字幕结束时间不能跨越相邻字幕".into());
                }
            }
        }

        // Replay explicit timing changes against baseline.
        #[derive(Clone)]
        struct ActiveItem {
            id: String,
            source_indices: Vec<usize>,
            start_ms: u64,
            end_ms: u64,
        }
        let mut active_items: Vec<ActiveItem> = base_units
            .iter()
            .map(|u| ActiveItem {
                id: u.id.to_owned(),
                source_indices: u.source_indices.clone(),
                start_ms: u.start_ms,
                end_ms: u.end_ms,
            })
            .collect();
        let mut touched_components: HashSet<usize> = HashSet::new();
        let mut last_change_for_target: HashMap<String, (Vec<usize>, u64, u64)> = HashMap::new();

        for change in changes {
            if change.target_id.is_empty()
                || change.target_id.len() > 256
                || !matches!(change.target_kind.as_str(), "entry" | "reviewGroup")
            {
                return Err("时间变更目标无效".into());
            }
            if change.before.start_ms >= change.before.end_ms
                || change.before.end_ms > duration
                || change.after.start_ms >= change.after.end_ms
                || change.after.end_ms > duration
                || change.before == change.after
            {
                return Err("时间变更范围无效或超出素材时长".into());
            }
            let src_indices = change
                .source_ids
                .iter()
                .map(|id| sources.get(id.as_str()).copied())
                .collect::<Option<Vec<_>>>();
            let Some(src_indices) =
                src_indices.filter(|ids| !ids.is_empty() && ids.windows(2).all(|w| w[0] < w[1]))
            else {
                return Err("时间变更来源无效".into());
            };
            let comp = root(&mut parents, src_indices[0]);
            if src_indices.iter().any(|&s| root(&mut parents, s) != comp) {
                return Err("时间变更来源跨组无效".into());
            }
            touched_components.insert(comp);

            // Match against active_items
            if let Some(pos) = active_items
                .iter()
                .position(|item| item.id == change.target_id && item.source_indices == src_indices)
            {
                let item = &mut active_items[pos];
                if item.start_ms == change.before.start_ms && item.end_ms == change.before.end_ms {
                    item.start_ms = change.after.start_ms;
                    item.end_ms = change.after.end_ms;
                } else if change.before.start_ms >= item.start_ms
                    && change.before.end_ms <= item.end_ms
                {
                    // Target was split from this baseline item in the same draft before timing.
                    item.start_ms = item.start_ms.min(change.after.start_ms);
                    item.end_ms = item.end_ms.max(change.after.end_ms);
                } else {
                    return Err("时间变更前值与基准版本不一致".into());
                }
            } else {
                // Target may be the result of a merge or split in the same draft.
                let src_set: HashSet<usize> = src_indices.iter().copied().collect();
                let overlapping: Vec<usize> = active_items
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| item.source_indices.iter().any(|s| src_set.contains(s)))
                    .map(|(i, _)| i)
                    .collect();
                if overlapping.is_empty() {
                    return Err("时间变更找不到对应基准条目".into());
                }
                let union_start = overlapping
                    .iter()
                    .map(|&i| active_items[i].start_ms)
                    .min()
                    .unwrap();
                let union_end = overlapping
                    .iter()
                    .map(|&i| active_items[i].end_ms)
                    .max()
                    .unwrap();
                let covers_all = overlapping
                    .iter()
                    .all(|&i| active_items[i].source_indices.iter().all(|s| src_set.contains(s)));
                if covers_all
                    && change.before.start_ms == union_start
                    && change.before.end_ms == union_end
                {
                    // Merge happened before timing: replace overlapping active items with merged target.
                    for &idx in overlapping.iter().rev() {
                        active_items.remove(idx);
                    }
                    active_items.push(ActiveItem {
                        id: change.target_id.clone(),
                        source_indices: src_indices.clone(),
                        start_ms: change.after.start_ms,
                        end_ms: change.after.end_ms,
                    });
                } else if change.before.start_ms >= union_start
                    && change.before.end_ms <= union_end
                {
                    // Split happened before timing: add new active item alongside parent envelope.
                    active_items.push(ActiveItem {
                        id: change.target_id.clone(),
                        source_indices: src_indices.clone(),
                        start_ms: change.after.start_ms,
                        end_ms: change.after.end_ms,
                    });
                } else {
                    return Err("时间变更前值与基准版本不一致".into());
                }
            }

            last_change_for_target.insert(
                change.target_id.clone(),
                (src_indices, change.after.start_ms, change.after.end_ms),
            );
        }

        // Verify untouched components did not change outer bounds, and touched components match replayed items.
        let mut authorized_ranges: HashMap<usize, (u64, u64)> = HashMap::new();
        for item in &active_items {
            extend_range(
                &mut authorized_ranges,
                root(&mut parents, item.source_indices[0]),
                item.start_ms,
                item.end_ms,
            );
        }

        for (&comp, &edited_range) in &edited_ranges {
            if !touched_components.contains(&comp) {
                if baseline_ranges.get(&comp).copied() != Some(edited_range) {
                    return Err("未记录时间变更的字幕外沿被修改".into());
                }
            } else {
                let auth = authorized_ranges
                    .get(&comp)
                    .copied()
                    .ok_or_else(|| "缺少时间变更授权范围".to_string())?;
                if edited_range.0 < auth.0 || edited_range.1 > auth.1 {
                    return Err("字幕最终时间超出时间变更记录范围".into());
                }
            }
        }

        // Verify every edited unit whose ID was explicitly timed matches its final TimingChange.
        for unit in &edited_units {
            if let Some((src_indices, after_start, after_end)) = last_change_for_target.get(unit.id)
            {
                if unit.source_indices == *src_indices
                    && (unit.start_ms != *after_start || unit.end_ms != *after_end)
                {
                    return Err("字幕最终时间与变更记录不一致".into());
                }
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subtitle_rejects_duplicate_members_and_out_of_range_review() {
        let source = vec![Segment {
            id: "original".into(),
            text: "甲。乙。".into(),
            start_ms: 0,
            end_ms: 1000,
        }];
        let mut entry = Entry::from(&source[0]);
        entry.start_ms = None;
        entry.end_ms = None;
        entry.review_group_id = Some("review".into());
        let mut right = entry.clone();
        right.id = "right".into();
        let mut draft = Correction {
            schema_version: 2,
            entries: vec![entry, right],
            review_groups: vec![ReviewGroup {
                id: "review".into(),
                member_ids: vec!["original".into(), "right".into()],
                start_ms: 0,
                end_ms: 1000,
                boundaries: vec![Boundary {
                    suggested_ms: 500,
                    ready: false,
                }],
            }],
        };
        assert!(draft.validate(&source, 1000).is_ok());
        draft.review_groups[0].boundaries[0].suggested_ms = 1000;
        draft.review_groups[0].boundaries[0].ready = true;
        assert!(draft.validate(&source, 1000).is_err());
        draft.review_groups[0].boundaries[0].suggested_ms = 500;
        draft.review_groups[0].member_ids[1] = "original".into();
        assert!(draft.validate(&source, 1000).is_err());
    }

    #[test]
    fn subtitle_manual_timing_contract_and_overlap_rules() {
        let source = vec![
            Segment { id: "s1".into(), text: "一".into(), start_ms: 0, end_ms: 1000 },
            Segment { id: "s2".into(), text: "二".into(), start_ms: 2000, end_ms: 3500 },
            Segment { id: "s3".into(), text: "三".into(), start_ms: 4000, end_ms: 5000 },
        ];
        let base = Correction::from_segments(&source);

        // Shift s2 earlier by 500ms -> [1500, 3000]
        let mut shifted = base.clone();
        shifted.entries[1].start_ms = Some(1500);
        shifted.entries[1].end_ms = Some(3000);
        // Without explicit TimingChange, rejected
        assert!(shifted.validate_against_baseline(&source, &base, 6000, None).is_err());
        // With valid TimingChange, accepted
        let change = TimingChange {
            target_id: "s2".into(),
            target_kind: "entry".into(),
            source_ids: vec!["s2".into()],
            op: TimingOp::Move,
            before: TimingRange { start_ms: 2000, end_ms: 3500 },
            after: TimingRange { start_ms: 1500, end_ms: 3000 },
        };
        assert!(shifted
            .validate_against_baseline(&source, &base, 6000, Some(&[change.clone()]))
            .is_ok());

        // Forged `before` rejected
        let mut forged = change.clone();
        forged.before.start_ms = 1900;
        assert!(shifted
            .validate_against_baseline(&source, &base, 6000, Some(&[forged]))
            .is_err());

        // New overlap with s1 rejected (s2 moved to [800, 2300] overlapping s1 [0, 1000])
        let mut overlapping = base.clone();
        overlapping.entries[1].start_ms = Some(800);
        overlapping.entries[1].end_ms = Some(2300);
        let ov_change = TimingChange {
            target_id: "s2".into(),
            target_kind: "entry".into(),
            source_ids: vec!["s2".into()],
            op: TimingOp::Move,
            before: TimingRange { start_ms: 2000, end_ms: 3500 },
            after: TimingRange { start_ms: 800, end_ms: 2300 },
        };
        assert!(overlapping
            .validate_against_baseline(&source, &base, 6000, Some(&[ov_change]))
            .is_err());

        // Historical overlap: allow keeping or shrinking overlap, reject expanding
        let hist_source = vec![
            Segment { id: "h1".into(), text: "甲".into(), start_ms: 1000, end_ms: 3000 },
            Segment { id: "h2".into(), text: "乙".into(), start_ms: 2500, end_ms: 4500 },
        ];
        let hist_base = Correction::from_segments(&hist_source);
        // Batch shift both by +500ms -> overlap stays 500ms -> allowed
        let mut hist_shifted = hist_base.clone();
        hist_shifted.entries[0].start_ms = Some(1500);
        hist_shifted.entries[0].end_ms = Some(3500);
        hist_shifted.entries[1].start_ms = Some(3000);
        hist_shifted.entries[1].end_ms = Some(5000);
        let batch_changes = vec![
            TimingChange {
                target_id: "h1".into(),
                target_kind: "entry".into(),
                source_ids: vec!["h1".into()],
                op: TimingOp::BatchShift,
                before: TimingRange { start_ms: 1000, end_ms: 3000 },
                after: TimingRange { start_ms: 1500, end_ms: 3500 },
            },
            TimingChange {
                target_id: "h2".into(),
                target_kind: "entry".into(),
                source_ids: vec!["h2".into()],
                op: TimingOp::BatchShift,
                before: TimingRange { start_ms: 2500, end_ms: 4500 },
                after: TimingRange { start_ms: 3000, end_ms: 5000 },
            },
        ];
        assert!(hist_shifted
            .validate_against_baseline(&hist_source, &hist_base, 6000, Some(&batch_changes))
            .is_ok());
        // Expanding overlap (h1 end -> 3200, overlap 700 > 500) -> rejected
        let mut hist_expand = hist_base.clone();
        hist_expand.entries[0].end_ms = Some(3200);
        assert!(hist_expand
            .validate_against_baseline(
                &hist_source,
                &hist_base,
                6000,
                Some(&[TimingChange {
                    target_id: "h1".into(),
                    target_kind: "entry".into(),
                    source_ids: vec!["h1".into()],
                    op: TimingOp::TrimEnd,
                    before: TimingRange { start_ms: 1000, end_ms: 3000 },
                    after: TimingRange { start_ms: 1000, end_ms: 3200 },
                }])
            )
            .is_err());
    }
}
