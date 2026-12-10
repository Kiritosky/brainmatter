//! `brief`: the entries of a project that matter most for a topic, without an LLM.

use super::{Engine, rows};
use crate::{
    brief::excerpt,
    error::{CoreError, Result},
    ids::ProjectId,
    model::*,
};

const DAY_MS: f64 = 86_400_000.0;

/// Search rank, kind weight (decisions and rules count more) and freshness (up to +50%, halving per 30 days).
pub(super) fn score(position: usize, kind: &str, age_days: f64) -> f64 {
    let weight = match kind {
        "decision" | "convention" | "correction" | "rule" => 1.5,
        "task" => 1.3,
        _ => 1.0,
    };
    let fresh = 1.0 + 0.5 * 0.5f64.powf(age_days.max(0.0) / 30.0);
    weight * fresh / (10 + position) as f64
}

impl Engine {
    /// The best entries about `topic` in `project` and below, best first. Empty topic: the most recent.
    pub fn brief(
        &self,
        project: &ProjectId,
        topic: &str,
        query_vector: impl FnOnce() -> Option<Vec<f32>>,
        now: i64,
    ) -> Result<Vec<BriefItem>> {
        let mut q = SearchQuery::new(topic);
        q.project = Some(project.clone());
        q.limit = 40;
        let hits = self.search_hybrid_with(&q, query_vector)?;
        let mut items = Vec::new();
        self.read(|c| {
            for (i, h) in hits.iter().enumerate() {
                if [TEMPLATE_KIND, SKILL_KIND, STATUS_KIND].contains(&h.node.kind.as_str()) {
                    continue;
                }
                // Deleted since the search: skip it.
                let n = match rows::live_node(c, &h.node.id) {
                    Ok(n) => n,
                    Err(CoreError::NotFound { .. }) => continue,
                    Err(e) => return Err(e),
                };
                let age = (now - n.updated_at) as f64 / DAY_MS;
                items.push((
                    i,
                    BriefItem {
                        excerpt: excerpt(&n.body, 280),
                        updated_at: n.updated_at,
                        score: score(i, &n.kind, age),
                        node: NodeBrief { id: n.id, title: n.title, kind: n.kind },
                    },
                ));
            }
            Ok(())
        })?;
        items.sort_by(|a, b| b.1.score.total_cmp(&a.1.score).then(a.0.cmp(&b.0)));
        Ok(items.into_iter().map(|(_, it)| it).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::score;

    #[test]
    fn fresh_beats_old_and_decisions_beat_notes() {
        assert!(score(0, "note", 0.0) > score(0, "note", 400.0));
        assert!(score(1, "decision", 0.0) > score(0, "note", 0.0));
        assert!(score(0, "task", 0.0) > score(0, "note", 0.0));
    }
}
