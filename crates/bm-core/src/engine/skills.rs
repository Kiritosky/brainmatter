//! The skill vault: entries of kind `skill`, with the description and, for imported
//! ones, their source in the props. Supporting files are attachments named by their
//! path inside the skill folder.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};

use super::{Engine, attachments, nodes, projects, rows, writer::Writer};
use crate::{
    error::{CoreError, Result},
    ids::{AttachmentId, NodeId, ProjectId},
    model::*,
    skills::skill_hash,
    templates::slug,
};

/// The prop behind [`SkillInfo::on_disk`].
const ON_DISK: &str = "on_disk";

/// A skill file whose content is in the blob store already.
pub(super) struct StoredFile {
    pub path: String,
    pub mime: String,
    pub size: i64,
    pub blob: String,
}

fn props_of(node: &Node) -> Map<String, Value> {
    match &node.props {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    }
}

fn description_of(node: &Node) -> String {
    let props = props_of(node);
    props.get("description").and_then(Value::as_str).unwrap_or_default().to_string()
}

fn source_of(node: &Node) -> Option<SkillSource> {
    serde_json::from_value(props_of(node).get("source")?.clone()).ok()
}

/// Unless the user chose, a skill with files goes as it is: its scripts have to be
/// on disk to run, and a model would otherwise write them out itself on every use.
fn on_disk_of(node: &Node, has_files: bool) -> bool {
    props_of(node).get(ON_DISK).and_then(Value::as_bool).unwrap_or(has_files)
}

fn hash_of(description: &str, body: &str, files: &[Attachment]) -> String {
    let pairs: Vec<(&str, &str)> =
        files.iter().map(|a| (a.filename.as_str(), a.blob_id.as_str())).collect();
    skill_hash(description, body, &pairs)
}

const VERSION_COLS: &str =
    "version, hash, description, body, files, saved_at, saved_by, reviewed_at";

/// The version, and whether all its files could be loaded.
fn version_from_row(conn: &Connection, r: &rusqlite::Row<'_>) -> Result<(SkillVersion, bool)> {
    let ids: Vec<AttachmentId> = serde_json::from_str(&r.get::<_, String>(4)?)?;
    let mut files = Vec::new();
    for id in ids {
        files.extend(attachments::get(conn, &id)?);
    }
    let complete =
        files.len() == serde_json::from_str::<Vec<String>>(&r.get::<_, String>(4)?)?.len();
    Ok((
        SkillVersion {
            version: r.get(0)?,
            hash: r.get(1)?,
            description: r.get(2)?,
            body: r.get(3)?,
            files,
            saved_at: r.get(5)?,
            saved_by: r.get(6)?,
            reviewed_at: r.get(7)?,
        },
        complete,
    ))
}

/// The newest version, or the newest reviewed one.
fn version_of(
    conn: &Connection,
    id: &NodeId,
    reviewed_only: bool,
) -> Result<Option<(SkillVersion, bool)>> {
    let filter = if reviewed_only { "AND reviewed_at IS NOT NULL" } else { "" };
    let sql = format!(
        "SELECT {VERSION_COLS} FROM skill_versions WHERE node_id = ?1 {filter}
         ORDER BY version DESC LIMIT 1"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let mut found = stmt.query([id])?;
    match found.next()? {
        Some(r) => Ok(Some(version_from_row(conn, r)?)),
        None => Ok(None),
    }
}

fn info(conn: &Connection, node: Node) -> Result<SkillInfo> {
    let files = attachments::of_node(conn, &node.id)?;
    let description = description_of(&node);
    let live_hash = hash_of(&description, &node.body, &files);
    let newest = version_of(conn, &node.id, false)?;
    let (hash, version) = match &newest {
        Some((v, _)) => (v.hash.clone(), v.version),
        None => (live_hash, 1),
    };
    let approved = match node.reviewed {
        true => None,
        // A version with a lost file would be served incomplete: better none.
        false => version_of(conn, &node.id, true)?
            .filter(|(v, complete)| *complete && v.hash != hash)
            .map(|(v, _)| v),
    };
    Ok(SkillInfo {
        slug: slug(&node.title),
        description,
        source: source_of(&node),
        on_disk: on_disk_of(&node, !files.is_empty()),
        files,
        projects: rows::projects_of(conn, &node.id)?,
        reviewed: node.reviewed,
        updated_at: node.updated_at,
        node: NodeBrief { id: node.id, title: node.title, kind: node.kind },
        body: node.body,
        hash,
        version,
        approved,
        pending: false,
    })
}

/// Called after every write: a skill whose content changed in it gets a new version, one
/// per skill however many edits and files the write had. Saving the same content again
/// only marks the version reviewed, when the user approved it.
pub(super) fn record_versions(w: &mut Writer<'_>) -> Result<()> {
    for id in w.upserted_nodes() {
        let Some(node) = rows::node(w.conn, &id)? else { continue };
        if node.kind != SKILL_KIND || node.deleted_at.is_some() {
            continue;
        }
        let files = attachments::of_node(w.conn, &id)?;
        let hash = hash_of(&description_of(&node), &node.body, &files);
        let newest: Option<(i64, String, Option<i64>)> = w
            .conn
            .query_row(
                "SELECT version, hash, reviewed_at FROM skill_versions
                 WHERE node_id = ?1 ORDER BY version DESC LIMIT 1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let reviewed_at = node.reviewed.then_some(w.now);
        match newest {
            Some((version, h, reviewed)) if h == hash => {
                // The user's undo of an approval takes the review back (an AI cannot).
                let unreview = !node.reviewed && !w.actor_is_ai && reviewed.is_some();
                if (reviewed_at.is_some() && reviewed.is_none()) || unreview {
                    w.conn.execute(
                        "UPDATE skill_versions SET reviewed_at = ?3 WHERE node_id = ?1 AND version = ?2",
                        params![id, version, reviewed_at],
                    )?;
                }
            }
            other => {
                let ids: Vec<&AttachmentId> = files.iter().map(|a| &a.id).collect();
                w.conn.execute(
                    "INSERT INTO skill_versions
                     (node_id, version, hash, description, body, files, saved_at, saved_by, reviewed_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        id,
                        other.map_or(1, |n| n.0 + 1),
                        hash,
                        description_of(&node),
                        node.body,
                        serde_json::to_string(&ids)?,
                        w.now,
                        w.actor,
                        reviewed_at
                    ],
                )?;
            }
        }
    }
    Ok(())
}

/// All live skills, by title.
fn all(conn: &Connection) -> Result<Vec<Node>> {
    let sql = format!(
        "SELECT {} FROM nodes WHERE kind = ?1 AND deleted_at IS NULL ORDER BY title COLLATE NOCASE",
        rows::NODE_COLS
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let found = stmt.query_map([SKILL_KIND], rows::node_from_row)?;
    Ok(found.collect::<rusqlite::Result<_>>()?)
}

fn live_skill(conn: &Connection, id: &NodeId) -> Result<Node> {
    let node = rows::live_node(conn, id)?;
    if node.kind != SKILL_KIND {
        return Err(CoreError::Invalid(format!("„{}“ is not a skill", node.title)));
    }
    Ok(node)
}

/// A slug is how clients call a skill, so two skills must not share one.
fn ensure_free(conn: &Connection, name: &str, except: Option<&NodeId>) -> Result<()> {
    if name.is_empty() {
        return Err(CoreError::Invalid("a skill's name needs letters or digits".into()));
    }
    let taken = all(conn)?.into_iter().find(|n| slug(&n.title) == name && Some(&n.id) != except);
    match taken {
        Some(other) => Err(CoreError::Conflict(format!(
            "the skill „{}“ already has the name {name}",
            other.title
        ))),
        None => Ok(()),
    }
}

fn clean_description(description: &str) -> Result<String> {
    let description = description.trim();
    if description.is_empty() {
        return Err(CoreError::Invalid("a skill needs a description".into()));
    }
    Ok(description.to_string())
}

/// The skill an import updates: one imported from the same place before, else one
/// with the same name.
fn to_update(conn: &Connection, repo: &str, path: &str, name: &str) -> Result<Option<NodeId>> {
    let skills = all(conn)?;
    let same_place = skills.iter().find(|n| {
        source_of(n).is_some_and(|s| s.repo.eq_ignore_ascii_case(repo) && s.path == path)
    });
    let found = same_place.or_else(|| skills.iter().find(|n| slug(&n.title) == name));
    Ok(found.map(|n| n.id.clone()))
}

/// Makes the skill's projects exactly `wanted`.
fn set_projects(w: &mut Writer<'_>, id: &NodeId, wanted: &[ProjectId]) -> Result<()> {
    let current: Vec<ProjectId> =
        rows::projects_of(w.conn, id)?.into_iter().map(|p| p.id).collect();
    for project in current.iter().filter(|p| !wanted.contains(p)) {
        projects::remove_member(w, project, id)?;
    }
    for project in wanted.iter().filter(|p| !current.contains(p)) {
        projects::add_member(w, project, id)?;
    }
    Ok(())
}

/// Replaces the skill's files, keeping those that stay the same so the history
/// shows only what changed.
fn replace_files(w: &mut Writer<'_>, id: &NodeId, files: &[StoredFile]) -> Result<()> {
    let current = attachments::of_node(w.conn, id)?;
    let same = |a: &Attachment, f: &StoredFile| a.filename == f.path && a.blob_id == f.blob;
    for old in current.iter().filter(|a| !files.iter().any(|f| same(a, f))) {
        attachments::remove(w, old)?;
    }
    for file in files.iter().filter(|f| !current.iter().any(|a| same(a, f))) {
        attachments::insert(w, id, &file.path, &file.mime, file.size, &file.blob)?;
    }
    Ok(())
}

/// What an AI changes about a skill's files needs the user's look again, like its text.
pub(super) fn after_file_change(w: &mut Writer<'_>, id: &NodeId) -> Result<()> {
    let node = rows::live_node(w.conn, id)?;
    if w.actor_is_ai && node.kind == SKILL_KIND && node.reviewed {
        let patch = NodePatch { reviewed: Some(false), ..Default::default() };
        nodes::update(w, id, patch)?;
    }
    Ok(())
}

impl Engine {
    /// The skill vault, by title. With a project: what applies there, which is
    /// global skills plus those of the project and its ancestors.
    pub fn skills(&self, project: Option<&ProjectId>) -> Result<Vec<SkillInfo>> {
        self.read(|c| {
            let applicable: Option<HashSet<ProjectId>> =
                project.map(|p| projects::ancestors_and_self(c, p)).transpose()?;
            let mut out = Vec::new();
            for node in all(c)? {
                let skill = info(c, node)?;
                let applies = skill.projects.is_empty()
                    || applicable
                        .as_ref()
                        .is_none_or(|a| skill.projects.iter().any(|p| a.contains(&p.id)));
                if applies {
                    out.push(skill);
                }
            }
            Ok(out)
        })
    }

    pub fn skill(&self, id: &NodeId) -> Result<SkillInfo> {
        self.read(|c| info(c, live_skill(c, id)?))
    }

    /// Creates a skill, or changes one together with its projects, as one change.
    pub fn save_skill(&self, ctx: &Ctx, input: SkillInput) -> Result<SkillInfo> {
        let title = rows::clean_title(&input.title)?;
        let description = clean_description(&input.description)?;
        let name = slug(&title);
        let id = match &input.id {
            None => {
                let summary = format!("Skill „{title}“ erstellt");
                self.write(ctx, summary, |w| {
                    ensure_free(w.conn, &name, None)?;
                    let node = NewNode {
                        title,
                        body: input.body,
                        kind: Some(SKILL_KIND.to_string()),
                        props: Some(json!({ "description": description })),
                        projects: input.projects,
                        ..Default::default()
                    };
                    Ok(nodes::create(w, node)?.id)
                })?
                .0
            }
            Some(id) => {
                let before = self.read(|c| live_skill(c, id))?;
                let mut props = props_of(&before);
                props.insert("description".into(), Value::String(description));
                let patch = NodePatch {
                    title: Some(title),
                    body: Some(BodyEdit::Replace(input.body)),
                    props: Some(Value::Object(props)),
                    ..Default::default()
                };
                let summary = format!("Skill „{}“ bearbeitet", before.title);
                let key = format!("update:{id}");
                self.write_coalesced(ctx, summary, Some(&key), |w| {
                    ensure_free(w.conn, &name, Some(id))?;
                    nodes::update(w, id, patch)?;
                    set_projects(w, id, &input.projects)?;
                    Ok(id.clone())
                })?
                .0
            }
        };
        self.skill(&id)
    }

    /// Whether connected tools get the skill's own files or a pointer to the vault; see
    /// [`SkillInfo::on_disk`]. Leaves the review as it is: this says nothing about the content.
    pub fn set_skill_on_disk(&self, ctx: &Ctx, id: &NodeId, on: bool) -> Result<SkillInfo> {
        let before = self.read(|c| live_skill(c, id))?;
        let mut props = props_of(&before);
        props.insert(ON_DISK.into(), Value::Bool(on));
        let patch = NodePatch {
            props: Some(Value::Object(props)),
            reviewed: Some(before.reviewed),
            ..Default::default()
        };
        let summary = match on {
            true => format!("Skill „{}“ als Dateien bereitgestellt", before.title),
            false => format!("Skill „{}“ über Brainmatter bereitgestellt", before.title),
        };
        self.write(ctx, summary, |w| nodes::update(w, id, patch))?;
        self.skill(id)
    }

    /// The skill an import from `repo` at `path` would update, if any; see
    /// [`Self::import_skills`].
    pub fn skill_to_update(&self, repo: &str, path: &str, name: &str) -> Result<Option<NodeId>> {
        self.read(|c| to_update(c, repo, path, name))
    }

    /// Brings fetched skills into the vault as one change. A skill imported from the
    /// same place before, else one with the same name, is updated in place: its
    /// description, text and files are replaced, its title and projects stay. New
    /// skills go into `projects`. Either way they count as the user's own.
    pub fn import_skills(
        &self,
        ctx: &Ctx,
        skills: Vec<SkillImport>,
        projects: &[ProjectId],
    ) -> Result<Vec<SkillInfo>> {
        if skills.is_empty() {
            return Ok(Vec::new());
        }
        let mut stored = Vec::with_capacity(skills.len());
        for skill in &skills {
            rows::clean_title(&skill.title)?;
            clean_description(&skill.description)?;
            stored.push(store_files(self, &skill.files)?);
        }
        let summary = match skills.as_slice() {
            [one] => format!("Skill „{}“ importiert", one.title.trim()),
            many => format!("{} Skills importiert", many.len()),
        };
        let (ids, _) = self.write(ctx, summary, |w| {
            let mut ids: Vec<NodeId> = Vec::with_capacity(skills.len());
            for (skill, files) in skills.into_iter().zip(&stored) {
                let name = slug(&skill.title);
                let existing = to_update(w.conn, &skill.source.repo, &skill.source.path, &name)?;
                let description = skill.description.trim().to_string();
                let id = match existing {
                    Some(id) if ids.contains(&id) => {
                        return Err(CoreError::Conflict(format!(
                            "two of these skills have the name {name}"
                        )));
                    }
                    Some(id) => {
                        let mut props = props_of(&rows::live_node(w.conn, &id)?);
                        props.insert("description".into(), Value::String(description));
                        props.insert("source".into(), serde_json::to_value(&skill.source)?);
                        let patch = NodePatch {
                            body: Some(BodyEdit::Replace(skill.body)),
                            props: Some(Value::Object(props)),
                            reviewed: Some(!w.actor_is_ai),
                            ..Default::default()
                        };
                        nodes::update(w, &id, patch)?;
                        id
                    }
                    None => {
                        // Public on GitHub already, so by default the clients get it as it is.
                        let props = json!({
                            "description": description,
                            "source": skill.source,
                            ON_DISK: true,
                        });
                        let node = NewNode {
                            title: skill.title,
                            body: skill.body,
                            kind: Some(SKILL_KIND.to_string()),
                            props: Some(props),
                            projects: projects.to_vec(),
                            ..Default::default()
                        };
                        nodes::create(w, node)?.id
                    }
                };
                replace_files(w, &id, files)?;
                ids.push(id);
            }
            Ok(ids)
        })?;
        ids.iter().map(|id| self.skill(id)).collect()
    }
}

/// Creates a skill inside a larger change, as the Markdown import does.
pub(super) fn create(
    w: &mut Writer<'_>,
    title: &str,
    description: &str,
    body: &str,
    projects: Vec<ProjectId>,
    files: &[StoredFile],
) -> Result<Node> {
    let node = NewNode {
        title: title.to_string(),
        body: body.to_string(),
        kind: Some(SKILL_KIND.to_string()),
        props: Some(json!({ "description": description.trim() })),
        projects,
        ..Default::default()
    };
    let node = nodes::create(w, node)?;
    replace_files(w, &node.id, files)?;
    Ok(node)
}

/// Whether a live skill has this name already.
pub(super) fn name_taken(conn: &Connection, name: &str) -> Result<bool> {
    Ok(all(conn)?.iter().any(|n| slug(&n.title) == name))
}

/// Puts files into the blob store before a change uses them: outside the
/// transaction, since encrypting files must not hold up writes.
pub(super) fn store_files(engine: &Engine, files: &[(String, Vec<u8>)]) -> Result<Vec<StoredFile>> {
    let mut out = Vec::with_capacity(files.len());
    for (path, bytes) in files {
        let path = crate::skills::clean_path(path)
            .ok_or_else(|| CoreError::Invalid(format!("„{path}“ is no file path")))?;
        let mime = attachments::clean_mime(None, &path);
        let blob = engine.blob_store()?.put(bytes)?;
        out.push(StoredFile { path, mime, size: bytes.len() as i64, blob });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use crate::{
        blobs::BlobStore,
        vault::{KdfParams, Vault},
    };

    use super::*;

    #[test]
    fn erasing_a_skill_drops_its_versions() {
        let dir = tempfile::tempdir().unwrap();
        let (vault, keys, _) = Vault::create(dir.path(), "pw", KdfParams::insecure_fast()).unwrap();
        let blobs = BlobStore::new(dir.path().join("blobs"), &keys.blob_key());
        let e = Engine::open(&vault.db_path(), &keys.db_key(), 2).unwrap().with_blobs(blobs);
        let ctx = Ctx::new(e.ensure_actor(ActorKind::User, "Nutzer").unwrap().id);
        let input = SkillInput {
            id: None,
            title: "PDF".into(),
            description: "d".into(),
            body: "b".into(),
            projects: vec![],
        };
        let id = e.save_skill(&ctx, input).unwrap().node.id;
        let count = |e: &Engine| -> i64 {
            e.read(|c| {
                Ok(c.query_row(
                    "SELECT count(*) FROM skill_versions WHERE node_id = ?1",
                    [&id],
                    |r| r.get(0),
                )?)
            })
            .unwrap()
        };
        assert_eq!(count(&e), 1);
        e.delete_node(&ctx, &id).unwrap();
        e.purge_node(&ctx, &id).unwrap();
        assert_eq!(count(&e), 0);
    }
}
