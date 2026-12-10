//! Text helpers for `brief`, the token-budgeted digest of a topic.

/// The start of `body` as plain text: headings and `[[links]]` unmarked, spaces collapsed,
/// whole sentences while they fit in `max_chars`. A first sentence longer than that is cut at a word.
pub fn excerpt(body: &str, max_chars: usize) -> String {
    let plain = body
        .lines()
        .map(|l| l.trim_start().trim_start_matches('#'))
        .collect::<Vec<_>>()
        .join(" ")
        .replace("[[", "")
        .replace("]]", "");
    let text = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = text.chars().collect();
    let mut out_len = 0; // chars kept so far
    for i in 0..chars.len() {
        let ends =
            matches!(chars[i], '.' | '!' | '?') && chars.get(i + 1).is_none_or(|c| *c == ' ');
        if !ends {
            continue;
        }
        if i + 1 > max_chars {
            break;
        }
        out_len = i + 1;
    }
    if out_len > 0 {
        return chars[..out_len].iter().collect();
    }
    if chars.len() <= max_chars {
        return text;
    }
    let cut = &chars[..max_chars];
    let at = cut.iter().rposition(|c| *c == ' ').filter(|p| *p > 0).unwrap_or(max_chars);
    format!("{}…", cut[..at].iter().collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::excerpt;

    #[test]
    fn excerpt_keeps_whole_sentences() {
        assert_eq!(
            excerpt("# Why\nWe chose A. Because B is slow. More text here.", 30),
            "Why We chose A."
        );
        let long = format!("{} end.", "word ".repeat(80));
        let e = excerpt(&long, 280);
        assert!(e.chars().count() <= 281 && e.ends_with('…'), "{e}");
        assert_eq!(excerpt("See [[Other Entry]] now", 280), "See Other Entry now");
    }
}
