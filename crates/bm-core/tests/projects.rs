//! Nested projects: any depth, in order, and a view shows its whole subtree.

use bm_core::{Engine, Vault, ids::ProjectId, model::*, vault::KdfParams};

fn setup() -> (tempfile::TempDir, Engine, Ctx) {
    let dir = tempfile::tempdir().unwrap();
    let (vault, keys, _) = Vault::create(dir.path(), "pw", KdfParams::insecure_fast()).unwrap();
    let engine = Engine::open(&vault.db_path(), &keys.db_key(), 2).unwrap();
    let user = Ctx::new(engine.ensure_actor(ActorKind::User, "Nutzer").unwrap().id);
    (dir, engine, user)
}

fn project(e: &Engine, ctx: &Ctx, name: &str, parent: Option<&ProjectId>) -> ProjectId {
    let input = NewProject { name: name.into(), parent: parent.cloned(), ..Default::default() };
    e.create_project(ctx, input).unwrap().id
}

#[test]
fn projects_nest_to_any_depth_and_views_include_everything_below() {
    let (_dir, e, ctx) = setup();
    let mut chain = vec![project(&e, &ctx, "Ebene 0", None)];
    for level in 1..6 {
        let parent = chain.last().unwrap().clone();
        chain.push(project(&e, &ctx, &format!("Ebene {level}"), Some(&parent)));
    }
    let other = project(&e, &ctx, "Anderes", None);

    let deepest = e
        .create_node(
            &ctx,
            NewNode {
                title: "Ganz unten".into(),
                projects: vec![chain[5].clone()],
                ..Default::default()
            },
        )
        .unwrap();

    for (level, id) in chain.iter().enumerate() {
        let view = e.graph_snapshot(Some(id)).unwrap();
        let ids: Vec<_> = view.nodes.iter().map(|n| &n.id).collect();
        assert_eq!(ids, [&deepest.id], "level {level} shows what is below it");
    }
    assert!(e.graph_snapshot(Some(&other)).unwrap().nodes.is_empty());

    // Parents come directly before their children, which the sidebar relies on.
    let names: Vec<_> = e.projects().unwrap().into_iter().map(|p| p.project.name).collect();
    let position = |n: &str| names.iter().position(|x| x == n).unwrap();
    for level in 1..6 {
        assert!(position(&format!("Ebene {}", level - 1)) < position(&format!("Ebene {level}")));
    }
}

fn status_nodes(e: &Engine, p: &ProjectId) -> usize {
    let snap = e.graph_snapshot(Some(p)).unwrap();
    snap.nodes.iter().filter(|n| n.kind == "status").count()
}

#[test]
fn status_is_created_then_replaced() {
    let (_dir, e, ctx) = setup();
    let p = project(&e, &ctx, "Alpha", None);
    let first =
        e.set_project_status(&ctx, &p, "Stage 1 done".into(), Some("44580ab".into())).unwrap();
    assert_eq!(first.reference.as_deref(), Some("44580ab"));
    let second = e.set_project_status(&ctx, &p, "Stage 2".into(), None).unwrap();
    let got = e.project_status(&p).unwrap().unwrap();
    assert_eq!(got.body, "Stage 2");
    assert_eq!(got.reference, None);
    assert_eq!(got.node.id, first.node.id);
    assert_eq!(got.node.id, second.node.id);
    assert_eq!(got.node.kind, "status");
    assert_eq!(got.node.title, "Status: Alpha");
    assert_eq!(status_nodes(&e, &p), 1);
}

#[test]
fn status_belongs_to_one_project() {
    let (_dir, e, ctx) = setup();
    let a = project(&e, &ctx, "A", None);
    let b = project(&e, &ctx, "B", Some(&a));
    e.set_project_status(&ctx, &a, "status a".into(), None).unwrap();
    e.set_project_status(&ctx, &b, "status b".into(), None).unwrap();
    assert_eq!(e.project_status(&a).unwrap().unwrap().body, "status a");
    assert_eq!(e.project_status(&b).unwrap().unwrap().body, "status b");
}

#[test]
fn overview_carries_the_status() {
    let (_dir, e, ctx) = setup();
    let p = project(&e, &ctx, "Alpha", None);
    e.set_project_status(&ctx, &p, "Stage 1 done".into(), None).unwrap();
    let overview = e.project_overview(&p).unwrap();
    assert_eq!(overview.status.unwrap().body, "Stage 1 done");
    assert!(overview.recent.iter().all(|n| n.kind != "status"));
}

#[test]
fn status_is_not_an_orphan() {
    let (_dir, e, ctx) = setup();
    let p = project(&e, &ctx, "Alpha", None);
    let s = e.set_project_status(&ctx, &p, "Stage 1".into(), None).unwrap();
    assert!(e.orphans(50).unwrap().iter().all(|n| n.id != s.node.id));
}

#[test]
fn empty_status_is_refused() {
    let (_dir, e, ctx) = setup();
    let p = project(&e, &ctx, "Alpha", None);
    let err = e.set_project_status(&ctx, &p, "  ".into(), None).unwrap_err();
    assert!(matches!(err, bm_core::error::CoreError::Invalid(_)));
}
