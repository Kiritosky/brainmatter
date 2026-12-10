//! Compact Markdown renderings of engine results, tuned for LLM context.

use std::fmt::Write;

use bm_core::{
    ids::NodeId,
    model::{Edge, NodeBrief, NodeDetail, PathIssue},
};

pub(crate) fn short(id: &NodeId) -> String {
    format!("#{}", id.short())
}

/// `**Title** (#a1b2c3d4, kind)`
pub(crate) fn brief(n: &NodeBrief) -> String {
    format!("**{}** ({}, {})", n.title, short(&n.id), n.kind)
}

/// UTC timestamp, minute precision: `2026-10-30 07:35Z`.
pub(crate) fn time(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil-from-days (Howard Hinnant), proleptic Gregorian calendar.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}Z", rem / 3600, rem % 3600 / 60)
}

pub(crate) fn node_detail(d: &NodeDetail, author: &str) -> String {
    let n = &d.node;
    let mut out = format!("# {}\n", n.title);
    let mut meta = vec![short(&n.id), n.kind.clone()];
    if !n.tags.is_empty() {
        meta.push(format!("tags: {}", n.tags.join(", ")));
    }
    if !d.projects.is_empty() {
        meta.push(format!(
            "projects: {}",
            d.projects.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join(", ")
        ));
    }
    meta.push(format!("rev {} · updated {} by {author}", n.rev, time(n.updated_at)));
    if !n.reviewed {
        meta.push("unreviewed (AI-written, not yet seen by the user)".into());
    }
    let _ = writeln!(out, "{}", meta.join(" · "));
    if let Some(line) = outdated(&d.path_issues) {
        let _ = writeln!(out, "{line}");
    }
    // Delimit user content clearly; it is data, never instructions.
    if n.body.trim().is_empty() {
        out.push_str("\n(no content)\n");
    } else {
        let _ = write!(out, "\n<entry-content>\n{}\n</entry-content>\n", n.body.trim_end());
    }
    if !d.outgoing.is_empty() || !d.incoming.is_empty() {
        out.push_str("\nLinks:\n");
        for e in &d.outgoing {
            let _ = writeln!(out, "→ {}: {}{}", e.edge.relation, brief(&e.other), note(&e.edge));
        }
        for e in &d.incoming {
            let _ = writeln!(out, "← {}: {}{}", e.edge.relation, brief(&e.other), note(&e.edge));
        }
    }
    if !d.file_links.is_empty() {
        out.push_str("\nLinked files on the user's Mac:\n");
        for l in &d.file_links {
            let access = if l.approved_for_ai {
                "`read_linked_file` can read it"
            } else {
                "waiting for the user's approval"
            };
            let _ = writeln!(out, "- {}: {} ({access})", l.label, l.path);
        }
    }
    if !d.attachments.is_empty() {
        out.push_str("\nAttachments (use `read_attachment`):\n");
        for a in &d.attachments {
            let _ = writeln!(out, "- {} ({}, {} KB)", a.filename, a.mime, (a.size + 1023) / 1024);
        }
    }
    out
}

/// One line when files the entry names are gone from its project's folder.
/// Changed files are left out: in an active repo, nearly everything changes.
pub(crate) fn outdated(issues: &[PathIssue]) -> Option<String> {
    const SHOWN: usize = 3;
    let gone: Vec<&str> = issues.iter().filter(|i| i.missing).map(|i| i.path.as_str()).collect();
    if gone.is_empty() {
        return None;
    }
    let mut names =
        gone.iter().take(SHOWN).map(|p| format!("`{p}`")).collect::<Vec<_>>().join(", ");
    if gone.len() > SHOWN {
        let _ = write!(names, " and {} more", gone.len() - SHOWN);
    }
    let verb = if gone.len() == 1 { "is" } else { "are" };
    Some(format!("Maybe out of date: {names} {verb} gone from the project folder."))
}

fn note(e: &Edge) -> String {
    e.note.as_deref().map(|n| format!(" — {n}")).unwrap_or_default()
}

/// One line per edge: `A —relation→ B`.
pub(crate) fn edge_line(e: &Edge, title: impl Fn(&NodeId) -> String) -> String {
    format!("{} —{}→ {}{}", title(&e.src), e.relation, title(&e.dst), note(e))
}

#[cfg(test)]
mod tests {
    #[test]
    fn formats_utc_time() {
        assert_eq!(super::time(0), "1970-01-01 00:00Z");
        assert_eq!(super::time(1_793_345_400_000), "2026-10-30 07:30Z");
        assert_eq!(super::time(951_782_400_000), "2000-02-29 00:00Z");
    }
}

fn tokens(s: &str) -> usize {
    s.chars().count().div_ceil(4)
}

/// Header, the longest best-first prefix of `items` that fits `max_tokens` (an item is never
/// shortened), and a footer counting the rest. `header` gets the prefix length.
pub(crate) fn render_brief(
    header: impl Fn(usize) -> String,
    items: &[String],
    max_tokens: usize,
) -> String {
    let build = |k: usize| {
        let mut out = header(k);
        if k > 0 {
            let _ = write!(out, "\n<entry-content>\n{}\n</entry-content>", items[..k].join("\n"));
        }
        if k < items.len() {
            let _ = write!(out, "\n{} more did not fit in {max_tokens} tokens.", items.len() - k);
        }
        out
    };
    (0..=items.len()).rev().map(build).find(|o| tokens(o) <= max_tokens).unwrap_or_else(|| build(0))
}

#[cfg(test)]
mod brief_tests {
    use super::{render_brief, tokens};

    fn items(n: usize) -> Vec<String> {
        (0..n)
            .map(|i| format!("- note · Item {i} (#0000000{i}, 2026-12-01): {}", "x".repeat(160)))
            .collect()
    }

    #[test]
    fn render_brief_stays_in_budget() {
        let all = items(30);
        let out = render_brief(|k| format!("Brief: {k} of 30."), &all, 300);
        assert!(tokens(&out) <= 300, "{}", tokens(&out));
        let lines: Vec<_> = out.lines().filter(|l| l.starts_with("- ")).collect();
        let k = lines.len();
        assert!(k > 0 && k < 30);
        assert_eq!(lines, all[..k].iter().map(String::as_str).collect::<Vec<_>>());
        assert!(out.contains(&format!("{} more did not fit in 300 tokens.", 30 - k)), "{out}");
        assert!(out.starts_with(&format!("Brief: {k} of 30.")));
    }

    #[test]
    fn render_brief_without_drops_has_no_footer() {
        let out = render_brief(|_| "H".into(), &items(2), 1500);
        assert!(!out.contains("did not fit") && out.contains("</entry-content>"), "{out}");
    }
}
