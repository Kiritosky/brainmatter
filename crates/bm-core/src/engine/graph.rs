//! Whole-view graph snapshots for rendering, and persisted layouts.

use std::collections::{HashMap, HashSet, VecDeque};

use rusqlite::{Connection, params};

use super::{analytics, edges, projects, rows, status};

/// A text column without copying it.
fn text<'a>(r: &'a rusqlite::Row<'_>, i: usize) -> rusqlite::Result<&'a str> {
    r.get_ref(i)?.as_str().map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e))
    })
}
use crate::{
    error::Result,
    ids::{NodeId, ProjectId},
    model::{
        EdgeOrigin, GraphEdge, GraphNode, GraphSnapshot, LayoutPosition, NodeBrief, PathStep,
        ProjectBrief, ProjectOverview, STATUS_KIND, Subgraph,
    },
};

pub(crate) const ALL_VIEW: &str = "all";

/// Live nodes of the view (everything, or a project including its
/// subprojects), the edges between them and their saved positions.
pub(crate) fn snapshot(conn: &Connection, project: Option<&ProjectId>) -> Result<GraphSnapshot> {
    let view = project.map_or(ALL_VIEW.to_string(), |p| p.as_str().to_string());
    let scope: Option<HashSet<ProjectId>> =
        project.map(|p| projects::subtree(conn, p)).transpose()?.map(|v| v.into_iter().collect());

    let mut memberships: HashMap<NodeId, Vec<ProjectId>> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT m.node_id, m.project_id FROM project_members m
             JOIN projects p ON p.id = m.project_id WHERE p.deleted_at IS NULL",
        )?;
        let rows =
            stmt.query_map([], |r| Ok((r.get::<_, NodeId>(0)?, r.get::<_, ProjectId>(1)?)))?;
        for row in rows {
            let (node, project) = row?;
            memberships.entry(node).or_default().push(project);
        }
    }

    let mut tags: HashMap<NodeId, Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached("SELECT node_id, tag FROM node_tags ORDER BY tag")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, NodeId>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (node, tag) = row?;
            tags.entry(node).or_default().push(tag);
        }
    }

    let mut nodes = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT n.id, n.title, n.kind, n.reviewed, n.updated_at, n.created_by,
                    lp.x, lp.y, coalesce(lp.pinned, 0)
             FROM nodes n INDEXED BY nodes_graph_idx
             LEFT JOIN layout_positions lp ON lp.view_id = ?1 AND lp.node_id = n.id
             WHERE n.deleted_at IS NULL AND n.kind NOT IN ('template', 'doc', 'skill')",
        )?;
        let rows = stmt.query_map([&view], |r| {
            Ok(GraphNode {
                id: r.get(0)?,
                title: r.get(1)?,
                kind: r.get(2)?,
                reviewed: r.get::<_, i64>(3)? != 0,
                updated_at: r.get(4)?,
                created_by: r.get(5)?,
                projects: Vec::new(),
                tags: Vec::new(),
                degree: 0,
                rank: 0.0,
                cluster: 0,
                x: r.get(6)?,
                y: r.get(7)?,
                pinned: r.get::<_, i64>(8)? != 0,
            })
        })?;
        for row in rows {
            let mut node = row?;
            node.projects = memberships.remove(&node.id).unwrap_or_default();
            node.tags = tags.remove(&node.id).unwrap_or_default();
            let in_scope =
                scope.as_ref().is_none_or(|s| node.projects.iter().any(|p| s.contains(p)));
            if in_scope {
                nodes.push(node);
            }
        }
    }

    // Only the columns needed, ends looked up by borrowed text: with 150,000 links this
    // halves the time of the whole snapshot.
    let mut edges = Vec::new();
    let mut links: Vec<(usize, usize)> = Vec::new();
    let mut degrees = vec![0i64; nodes.len()];
    {
        let index: HashMap<&str, usize> =
            nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), i)).collect();
        let mut stmt = conn.prepare_cached(
            "SELECT id, src, dst, relation, origin FROM edges WHERE deleted_at IS NULL",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let (Some(&a), Some(&b)) = (index.get(text(r, 1)?), index.get(text(r, 2)?)) else {
                continue;
            };
            degrees[a] += 1;
            degrees[b] += 1;
            links.push((a, b));
            edges.push(GraphEdge {
                id: r.get(0)?,
                src: nodes[a].id.clone(),
                dst: nodes[b].id.clone(),
                relation: r.get(3)?,
                origin: EdgeOrigin::parse(text(r, 4)?),
            });
        }
    }
    for (node, degree) in nodes.iter_mut().zip(degrees) {
        node.degree = degree;
    }
    let ranks = analytics::pagerank(nodes.len(), &links);
    let clusters = analytics::clusters(nodes.len(), &links);
    for ((node, rank), cluster) in nodes.iter_mut().zip(ranks).zip(clusters) {
        node.rank = rank;
        node.cluster = cluster;
    }

    Ok(GraphSnapshot { view, nodes, edges })
}

/// What changed of a view, so that a large one need not be loaded again for one entry.
///
/// Holds those of `ids` that are still in the view and every live link of theirs to an
/// entry in the view. Whatever of `ids` is missing has left it. Rank and cluster depend
/// on the whole view: they are 0 here, and the app keeps what it had.
pub(crate) fn part(
    conn: &Connection,
    project: Option<&ProjectId>,
    ids: &[NodeId],
) -> Result<GraphSnapshot> {
    let view = project.map_or(ALL_VIEW.to_string(), |p| p.as_str().to_string());
    let scope: Option<HashSet<ProjectId>> =
        project.map(|p| projects::subtree(conn, p)).transpose()?.map(|v| v.into_iter().collect());

    let mut node_stmt = conn.prepare_cached(
        "SELECT n.id, n.title, n.kind, n.reviewed, n.updated_at, n.created_by,
                lp.x, lp.y, coalesce(lp.pinned, 0)
         FROM nodes n LEFT JOIN layout_positions lp ON lp.view_id = ?1 AND lp.node_id = n.id
         WHERE n.id = ?2 AND n.deleted_at IS NULL AND n.kind NOT IN ('template', 'doc', 'skill')",
    )?;
    let mut member_stmt = conn.prepare_cached(
        "SELECT m.project_id FROM project_members m JOIN projects p ON p.id = m.project_id
         WHERE m.node_id = ?1 AND p.deleted_at IS NULL",
    )?;
    let mut tag_stmt =
        conn.prepare_cached("SELECT tag FROM node_tags WHERE node_id = ?1 ORDER BY tag")?;
    // The entry as the view shows it, or None if it is not in the view.
    let mut load = |id: &NodeId| -> Result<Option<GraphNode>> {
        let mut rows = node_stmt.query(params![view, id])?;
        let Some(r) = rows.next()? else { return Ok(None) };
        let mut node = GraphNode {
            id: r.get(0)?,
            title: r.get(1)?,
            kind: r.get(2)?,
            reviewed: r.get::<_, i64>(3)? != 0,
            updated_at: r.get(4)?,
            created_by: r.get(5)?,
            projects: Vec::new(),
            tags: Vec::new(),
            degree: 0,
            rank: 0.0,
            cluster: 0,
            x: r.get(6)?,
            y: r.get(7)?,
            pinned: r.get::<_, i64>(8)? != 0,
        };
        drop(rows);
        node.projects =
            member_stmt.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        if scope.as_ref().is_some_and(|s| !node.projects.iter().any(|p| s.contains(p))) {
            return Ok(None);
        }
        node.tags = tag_stmt.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        Ok(Some(node))
    };

    let mut nodes = Vec::new();
    let mut in_view: HashMap<NodeId, bool> = HashMap::new();
    for id in ids {
        if in_view.contains_key(id) {
            continue;
        }
        let node = load(id)?;
        in_view.insert(id.clone(), node.is_some());
        nodes.extend(node);
    }

    let mut edge_stmt = conn.prepare_cached(
        "SELECT id, src, dst, relation, origin FROM edges
         WHERE deleted_at IS NULL AND (src = ?1 OR dst = ?1)",
    )?;
    let mut edges = Vec::new();
    let mut seen = HashSet::new();
    let touched: Vec<NodeId> = nodes.iter().map(|n| n.id.clone()).collect();
    for id in &touched {
        let found: Vec<GraphEdge> = edge_stmt
            .query_map([id], |r| {
                Ok(GraphEdge {
                    id: r.get(0)?,
                    src: r.get(1)?,
                    dst: r.get(2)?,
                    relation: r.get(3)?,
                    origin: EdgeOrigin::parse(text(r, 4)?),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        for edge in found {
            if seen.contains(&edge.id) {
                continue;
            }
            let other = if &edge.src == id { &edge.dst } else { &edge.src };
            let shown = match in_view.get(other) {
                Some(shown) => *shown,
                None => {
                    let shown = load(other)?.is_some();
                    in_view.insert(other.clone(), shown);
                    shown
                }
            };
            if shown {
                seen.insert(edge.id.clone());
                edges.push(edge);
            }
        }
    }
    let mut degrees: HashMap<&NodeId, i64> = HashMap::new();
    for e in &edges {
        *degrees.entry(&e.src).or_default() += 1;
        *degrees.entry(&e.dst).or_default() += 1;
    }
    let degrees: HashMap<NodeId, i64> = degrees.into_iter().map(|(k, v)| (k.clone(), v)).collect();
    for node in &mut nodes {
        node.degree = degrees.get(&node.id).copied().unwrap_or(0);
    }
    Ok(GraphSnapshot { view, nodes, edges })
}

/// Layout is view state, not knowledge: stored without change sets.
pub(crate) fn save_layout(
    conn: &Connection,
    view: &str,
    positions: &[LayoutPosition],
) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO layout_positions (view_id, node_id, x, y, pinned)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM nodes WHERE id = ?2)
         ON CONFLICT (view_id, node_id) DO UPDATE SET x = excluded.x, y = excluded.y,
                                                      pinned = excluded.pinned",
    )?;
    for p in positions {
        if p.x.is_finite() && p.y.is_finite() {
            stmt.execute(params![view, p.node, p.x, p.y, p.pinned])?;
        }
    }
    Ok(())
}

/// Breadth-first traversal over live edges in both directions.
pub(crate) fn neighborhood(
    conn: &Connection,
    root: &NodeId,
    depth: usize,
    limit: usize,
) -> Result<Subgraph> {
    let root_brief = rows::live_node(conn, root).map(|n| NodeBrief {
        id: n.id,
        title: n.title,
        kind: n.kind,
    })?;
    let mut seen: HashMap<NodeId, usize> = HashMap::from([(root.clone(), 0)]);
    let mut order = vec![(root_brief, 0)];
    let mut queue = VecDeque::from([(root.clone(), 0usize)]);
    let mut truncated = false;

    'bfs: while let Some((id, d)) = queue.pop_front() {
        if d >= depth {
            continue;
        }
        for e in edges::active_edges_of(conn, &id)? {
            let other = if e.src == id { e.dst } else { e.src };
            if seen.contains_key(&other) {
                continue;
            }
            if order.len() >= limit {
                truncated = true;
                break 'bfs;
            }
            if let Some(b) = rows::brief(conn, &other)? {
                seen.insert(other.clone(), d + 1);
                order.push((b, d + 1));
                queue.push_back((other, d + 1));
            }
        }
    }

    let mut found = Vec::new();
    let mut edge_ids = HashSet::new();
    for (b, _) in &order {
        for e in edges::active_edges_from(conn, &b.id)? {
            if seen.contains_key(&e.dst) && edge_ids.insert(e.id.clone()) {
                found.push(e);
            }
        }
    }
    Ok(Subgraph { root: root.clone(), nodes: order, edges: found, truncated })
}

/// Shortest path (fewest hops, any edge direction), or `None` if the nodes
/// are not connected within `max_depth` hops.
pub(crate) fn shortest_path(
    conn: &Connection,
    from: &NodeId,
    to: &NodeId,
    max_depth: usize,
) -> Result<Option<Vec<PathStep>>> {
    rows::live_node(conn, from)?;
    rows::live_node(conn, to)?;
    let mut parent: HashMap<NodeId, Option<(NodeId, crate::model::Edge)>> =
        HashMap::from([(from.clone(), None)]);
    let mut queue = VecDeque::from([(from.clone(), 0usize)]);
    while let Some((id, d)) = queue.pop_front() {
        if &id == to {
            break;
        }
        if d >= max_depth {
            continue;
        }
        for e in edges::active_edges_of(conn, &id)? {
            let other = if e.src == id { e.dst.clone() } else { e.src.clone() };
            if !parent.contains_key(&other) {
                parent.insert(other.clone(), Some((id.clone(), e)));
                queue.push_back((other, d + 1));
            }
        }
    }
    if !parent.contains_key(to) {
        return Ok(None);
    }
    let mut steps = Vec::new();
    let mut cur = to.clone();
    loop {
        let via = parent.get(&cur).cloned().flatten();
        let node = rows::brief(conn, &cur)?.expect("visited nodes exist");
        let prev = via.as_ref().map(|(p, _)| p.clone());
        steps.push(PathStep { node, via: via.map(|(_, e)| e) });
        match prev {
            Some(p) => cur = p,
            None => break,
        }
    }
    steps.reverse();
    Ok(Some(steps))
}

pub(crate) fn project_overview(conn: &Connection, id: &ProjectId) -> Result<ProjectOverview> {
    let project = rows::live_project(conn, id)?;
    let all = projects::list(conn)?;

    let mut path = Vec::new();
    let mut cur = project.parent_id.clone();
    while let Some(pid) = cur {
        let Some(p) = all.iter().find(|s| s.project.id == pid) else { break };
        path.insert(0, ProjectBrief { id: p.project.id.clone(), name: p.project.name.clone() });
        cur = p.project.parent_id.clone();
    }
    let subprojects =
        all.iter().filter(|s| s.project.parent_id.as_ref() == Some(id)).cloned().collect();

    let snap = snapshot(conn, Some(id))?;
    let brief = |n: &GraphNode| NodeBrief {
        id: n.id.clone(),
        title: n.title.clone(),
        kind: n.kind.clone(),
    };
    let mut by_rank: Vec<&GraphNode> = snap.nodes.iter().filter(|n| n.degree > 0).collect();
    by_rank.sort_by(|a, b| b.rank.total_cmp(&a.rank).then_with(|| a.title.cmp(&b.title)));
    let hubs: Vec<(NodeBrief, i64)> =
        by_rank.iter().take(10).map(|n| (brief(n), n.degree)).collect();

    // Clusters are numbered by size; singletons are not a theme.
    let mut themes: Vec<Vec<NodeBrief>> = Vec::new();
    for cluster in 0..=snap.nodes.iter().map(|n| n.cluster).max().unwrap_or(0) {
        let members: Vec<&&GraphNode> = by_rank.iter().filter(|n| n.cluster == cluster).collect();
        if members.len() >= 3 && themes.len() < 6 {
            themes.push(members.iter().take(5).map(|n| brief(n)).collect());
        }
    }

    let mut by_recency: Vec<_> = snap.nodes.iter().collect();
    // Ids sort by creation, which settles entries changed in the same millisecond.
    by_recency.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.id.cmp(&a.id)));
    let brief = |n: &GraphNode| NodeBrief {
        id: n.id.clone(),
        title: n.title.clone(),
        kind: n.kind.clone(),
    };
    let recent =
        by_recency.iter().filter(|n| n.kind != STATUS_KIND).take(10).map(|n| brief(n)).collect();

    let mut kinds: HashMap<String, usize> = HashMap::new();
    for n in &snap.nodes {
        *kinds.entry(n.kind.clone()).or_default() += 1;
    }
    let mut kinds: Vec<(String, usize)> = kinds.into_iter().collect();
    kinds.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let tasks = snap.nodes.iter().filter(|n| n.kind == "task").take(20).map(brief).collect();
    let unreviewed = snap.nodes.iter().filter(|n| !n.reviewed).count();

    Ok(ProjectOverview {
        project,
        path,
        subprojects,
        node_count: snap.nodes.len(),
        edge_count: snap.edges.len(),
        hubs,
        themes,
        recent,
        kinds,
        tasks,
        unreviewed,
        status: status::of_project(conn, id)?.map(status::to_status),
    })
}
