//! `brief` ranking: decisions first, no templates, skills or status.

use bm_core::{Engine, Vault, ids::ProjectId, model::*, time::now_ms, vault::KdfParams};

fn setup() -> (tempfile::TempDir, Engine, Ctx, ProjectId) {
    let dir = tempfile::tempdir().unwrap();
    let (vault, keys, _) = Vault::create(dir.path(), "pw", KdfParams::insecure_fast()).unwrap();
    let e = Engine::open(&vault.db_path(), &keys.db_key(), 2).unwrap();
    let user = Ctx::new(e.ensure_actor(ActorKind::User, "Lasse").unwrap().id);
    let p = e.create_project(&user, NewProject { name: "P".into(), ..Default::default() }).unwrap();
    (dir, e, user, p.id)
}

fn add(e: &Engine, u: &Ctx, p: &ProjectId, kind: &str, title: &str, body: &str) {
    let input = NewNode {
        title: title.into(),
        body: body.into(),
        kind: Some(kind.into()),
        projects: vec![p.clone()],
        ..Default::default()
    };
    e.create_node(u, input).unwrap();
}

#[test]
fn brief_prefers_decisions_and_fresh_entries() {
    let (_d, e, u, p) = setup();
    add(&e, &u, &p, "note", "Plain", "The index is rebuilt nightly.");
    add(&e, &u, &p, "decision", "Chosen", "The index is rebuilt nightly.");
    let items = e.brief(&p, "index", || None, now_ms()).unwrap();
    assert_eq!(items[0].node.title, "Chosen");
    assert_eq!(items.len(), 2);
    // Age weighting is covered by `fresh_beats_old_and_decisions_beat_notes` (no clock hook here).
}

#[test]
fn brief_skips_templates_skills_status() {
    let (_d, e, u, p) = setup();
    for kind in ["template", "skill", "status", "note"] {
        add(&e, &u, &p, kind, &format!("About {kind}"), "index words");
    }
    let items = e.brief(&p, "index", || None, now_ms()).unwrap();
    let titles: Vec<_> = items.iter().map(|i| i.node.title.as_str()).collect();
    assert_eq!(titles, ["About note"]);
}
