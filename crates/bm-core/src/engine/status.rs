//! A project's status: its newest live entry of kind `status` that is a direct member.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

use super::{Engine, nodes, rows};
use crate::{
    error::{CoreError, Result},
    ids::ProjectId,
    model::*,
};

/// The project's status entry, if any.
pub(super) fn of_project(conn: &Connection, project: &ProjectId) -> Result<Option<Node>> {
    let cols = rows::NODE_COLS.split(", ").map(|c| format!("n.{c}")).collect::<Vec<_>>().join(", ");
    let sql = format!(
        "SELECT {cols} FROM nodes n JOIN project_members m ON m.node_id = n.id
         WHERE m.project_id = ?1 AND n.kind = ?2 AND n.deleted_at IS NULL
         ORDER BY n.updated_at DESC, n.id DESC LIMIT 1"
    );
    Ok(conn
        .prepare_cached(&sql)?
        .query_row((project, STATUS_KIND), rows::node_from_row)
        .optional()?)
}

pub(super) fn to_status(node: Node) -> ProjectStatus {
    let reference =
        node.props.as_ref().and_then(|p| p.get("ref")).and_then(Value::as_str).map(str::to_string);
    ProjectStatus {
        reference,
        body: node.body,
        updated_at: node.updated_at,
        updated_by: node.updated_by,
        node: NodeBrief { id: node.id, title: node.title, kind: node.kind },
    }
}

impl Engine {
    /// Where the project stands, as last set.
    pub fn project_status(&self, project: &ProjectId) -> Result<Option<ProjectStatus>> {
        self.read(|c| {
            rows::live_project(c, project)?;
            Ok(of_project(c, project)?.map(to_status))
        })
    }

    /// Replaces the project's status (body and reference), or creates it.
    pub fn set_project_status(
        &self,
        ctx: &Ctx,
        project: &ProjectId,
        body: String,
        reference: Option<String>,
    ) -> Result<ProjectStatus> {
        let body = body.trim().to_string();
        if body.is_empty() {
            return Err(CoreError::Invalid("a status needs text".into()));
        }
        let props = reference
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .map_or(Value::Null, |r| json!({ "ref": r }));
        let name = self.read(|c| Ok(rows::live_project(c, project)?.name))?;
        let title = format!("Status: {name}");
        let (node, _) = self.write(ctx, format!("Status von „{name}“ gesetzt"), |w| {
            match of_project(w.conn, project)? {
                Some(old) => {
                    let patch = NodePatch {
                        title: Some(title),
                        body: Some(BodyEdit::Replace(body)),
                        props: Some(props),
                        ..Default::default()
                    };
                    nodes::update(w, &old.id, patch)
                }
                None => nodes::create(
                    w,
                    NewNode {
                        title,
                        body,
                        kind: Some(STATUS_KIND.to_string()),
                        props: Some(props),
                        projects: vec![project.clone()],
                        ..Default::default()
                    },
                ),
            }
        })?;
        Ok(to_status(node))
    }
}
