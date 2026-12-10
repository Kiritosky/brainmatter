//! Schema migrations, tracked via `PRAGMA user_version`.

use rusqlite::Connection;

use super::StoreError;

type DataStep = fn(&Connection) -> rusqlite::Result<()>;

/// Index `i` migrates the schema from version `i` to `i + 1`: DDL, then an
/// optional Rust step for data that SQL cannot compute. Never edit a released
/// migration; append a new one instead.
const MIGRATIONS: &[(&str, Option<DataStep>)] = &[
    (V1, None),
    (V2, Some(backfill_wikilink_refs)),
    (V3, None),
    (V4, None),
    (V5, None),
    (V6, None),
    (V7, None),
    (V8, None),
    (V9, None),
    (V10, None),
    (V11, None),
    (V12, Some(backfill_skill_versions)),
];

pub(super) fn migrate(conn: &mut Connection) -> Result<(), StoreError> {
    let current: u32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let latest = MIGRATIONS.len() as u32;
    if current > latest {
        return Err(StoreError::SchemaTooNew { found: current, supported: latest });
    }
    for (i, (sql, data)) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        if let Some(step) = data {
            step(&tx)?;
        }
        tx.pragma_update(None, "user_version", i as u32 + 1)?;
        tx.commit()?;
    }
    Ok(())
}

// Timestamps are Unix epoch milliseconds. IDs are UUIDv7 strings.
const V1: &str = r#"
CREATE TABLE actors (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('user', 'ai')),
    name          TEXT NOT NULL,
    color         TEXT,
    token_hash    BLOB UNIQUE,
    scopes        TEXT NOT NULL DEFAULT '[]',
    project_scope TEXT,
    created_at    INTEGER NOT NULL,
    last_seen_at  INTEGER,
    revoked_at    INTEGER
);

-- `seq` is an explicit INTEGER PRIMARY KEY so the rowid stays stable across
-- VACUUM; nodes_fts is keyed on it.
CREATE TABLE nodes (
    seq        INTEGER PRIMARY KEY,
    id         TEXT NOT NULL UNIQUE,
    title      TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',
    kind       TEXT NOT NULL DEFAULT 'note',
    props      TEXT,
    reviewed   INTEGER NOT NULL DEFAULT 1,
    rev        INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES actors(id),
    updated_by TEXT NOT NULL REFERENCES actors(id),
    deleted_at INTEGER
);
CREATE INDEX nodes_title_idx ON nodes(title COLLATE NOCASE) WHERE deleted_at IS NULL;
CREATE INDEX nodes_updated_idx ON nodes(updated_at);

CREATE TABLE edges (
    id         TEXT PRIMARY KEY,
    src        TEXT NOT NULL REFERENCES nodes(id),
    dst        TEXT NOT NULL REFERENCES nodes(id),
    relation   TEXT NOT NULL DEFAULT 'related_to',
    weight     REAL NOT NULL DEFAULT 1.0,
    note       TEXT,
    origin     TEXT NOT NULL DEFAULT 'manual'
               CHECK (origin IN ('manual', 'wikilink', 'ai', 'suggestion')),
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES actors(id),
    deleted_at INTEGER
);
CREATE UNIQUE INDEX edges_unique_idx ON edges(src, dst, relation) WHERE deleted_at IS NULL;
CREATE INDEX edges_dst_idx ON edges(dst);

CREATE TABLE projects (
    id          TEXT PRIMARY KEY,
    parent_id   TEXT REFERENCES projects(id),
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color       TEXT,
    icon        TEXT,
    sort        INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    created_by  TEXT NOT NULL REFERENCES actors(id),
    deleted_at  INTEGER
);
CREATE INDEX projects_parent_idx ON projects(parent_id);

CREATE TABLE project_members (
    project_id TEXT NOT NULL REFERENCES projects(id),
    node_id    TEXT NOT NULL REFERENCES nodes(id),
    added_at   INTEGER NOT NULL,
    added_by   TEXT NOT NULL REFERENCES actors(id),
    PRIMARY KEY (project_id, node_id)
) WITHOUT ROWID;
CREATE INDEX project_members_node_idx ON project_members(node_id);

CREATE TABLE node_tags (
    node_id TEXT NOT NULL REFERENCES nodes(id),
    tag     TEXT NOT NULL,
    PRIMARY KEY (node_id, tag)
) WITHOUT ROWID;
CREATE INDEX node_tags_tag_idx ON node_tags(tag);

-- Persisted graph layout per view, so the mental map stays stable.
-- view_id is a project id or 'all'.
CREATE TABLE layout_positions (
    view_id TEXT NOT NULL,
    node_id TEXT NOT NULL REFERENCES nodes(id),
    x       REAL NOT NULL,
    y       REAL NOT NULL,
    pinned  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (view_id, node_id)
) WITHOUT ROWID;

CREATE TABLE attachments (
    id         TEXT PRIMARY KEY,
    node_id    TEXT NOT NULL REFERENCES nodes(id),
    filename   TEXT NOT NULL,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    blob_id    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES actors(id),
    deleted_at INTEGER
);
CREATE INDEX attachments_node_idx ON attachments(node_id);

-- One change set per user action or MCP tool call; the unit of undo.
CREATE TABLE change_sets (
    id          TEXT PRIMARY KEY,
    actor_id    TEXT NOT NULL REFERENCES actors(id),
    client_name TEXT,
    tool        TEXT,
    summary     TEXT NOT NULL DEFAULT '',
    at          INTEGER NOT NULL,
    reverted_by TEXT REFERENCES change_sets(id)
);
CREATE INDEX change_sets_at_idx ON change_sets(at);

-- before/after are zstd-compressed JSON snapshots; NULL means "did not exist".
CREATE TABLE revisions (
    id            INTEGER PRIMARY KEY,
    change_set_id TEXT NOT NULL REFERENCES change_sets(id),
    entity_type   TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    rev           INTEGER NOT NULL,
    before        BLOB,
    after         BLOB
);
CREATE INDEX revisions_entity_idx ON revisions(entity_type, entity_id);
CREATE INDEX revisions_change_set_idx ON revisions(change_set_id);

CREATE TABLE embeddings (
    node_id      TEXT PRIMARY KEY REFERENCES nodes(id),
    model        TEXT NOT NULL,
    dim          INTEGER NOT NULL,
    vec          BLOB NOT NULL,
    content_hash BLOB NOT NULL
);

CREATE TABLE link_suggestions (
    src        TEXT NOT NULL REFERENCES nodes(id),
    dst        TEXT NOT NULL REFERENCES nodes(id),
    score      REAL NOT NULL,
    status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'dismissed')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (src, dst)
) WITHOUT ROWID;

-- Never stores note content, only what was called by whom.
CREATE TABLE activity_log (
    id           INTEGER PRIMARY KEY,
    actor_id     TEXT NOT NULL REFERENCES actors(id),
    tool         TEXT NOT NULL,
    args_summary TEXT,
    duration_ms  INTEGER,
    at           INTEGER NOT NULL
);
CREATE INDEX activity_log_at_idx ON activity_log(at);

-- Full-text index. Lives inside SQLCipher, so it is encrypted at rest too.
-- Kept in sync by triggers; soft-deleted nodes are removed from the index.
CREATE VIRTUAL TABLE nodes_fts USING fts5(
    title, body, tags,
    tokenize = "unicode61 remove_diacritics 2",
    prefix = '2 3'
);

CREATE TRIGGER nodes_fts_ai AFTER INSERT ON nodes WHEN new.deleted_at IS NULL BEGIN
    INSERT INTO nodes_fts(rowid, title, body, tags) VALUES (new.seq, new.title, new.body, '');
END;

CREATE TRIGGER nodes_fts_au AFTER UPDATE OF title, body, deleted_at ON nodes BEGIN
    DELETE FROM nodes_fts WHERE rowid = old.seq;
    INSERT INTO nodes_fts(rowid, title, body, tags)
        SELECT new.seq, new.title, new.body,
               coalesce((SELECT group_concat(tag, ' ') FROM node_tags WHERE node_id = new.id), '')
        WHERE new.deleted_at IS NULL;
END;

CREATE TRIGGER nodes_fts_ad AFTER DELETE ON nodes BEGIN
    DELETE FROM nodes_fts WHERE rowid = old.seq;
END;

CREATE TRIGGER node_tags_fts_ai AFTER INSERT ON node_tags BEGIN
    UPDATE nodes_fts
       SET tags = (SELECT group_concat(tag, ' ') FROM node_tags WHERE node_id = new.node_id)
     WHERE rowid = (SELECT seq FROM nodes WHERE id = new.node_id);
END;

CREATE TRIGGER node_tags_fts_ad AFTER DELETE ON node_tags BEGIN
    UPDATE nodes_fts
       SET tags = coalesce((SELECT group_concat(tag, ' ') FROM node_tags WHERE node_id = old.node_id), '')
     WHERE rowid = (SELECT seq FROM nodes WHERE id = old.node_id);
END;
"#;

// Every `[[target]]` per node (lowercased), resolved or not, so creating a node
// can find the entries that already link to its title via an index lookup.
const V2: &str = r#"
CREATE TABLE wikilink_refs (
    src    TEXT NOT NULL REFERENCES nodes(id),
    target TEXT NOT NULL,
    PRIMARY KEY (target, src)
) WITHOUT ROWID;
CREATE INDEX wikilink_refs_src_idx ON wikilink_refs(src);
"#;

fn backfill_wikilink_refs(conn: &Connection) -> rusqlite::Result<()> {
    let mut select = conn.prepare("SELECT id, body FROM nodes WHERE deleted_at IS NULL")?;
    let mut insert =
        conn.prepare("INSERT OR IGNORE INTO wikilink_refs (src, target) VALUES (?1, ?2)")?;
    let rows: Vec<(String, String)> =
        select.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    for (id, body) in rows {
        for target in crate::wikilinks::targets(&body) {
            insert.execute(rusqlite::params![id, target.to_lowercase()])?;
        }
    }
    Ok(())
}

// Built-in FTS5 `rank` with our column weights (title 5×, body 1×, tags 2×), so
// `ORDER BY rank LIMIT n` can rank without an extra bm25() call per row.
const V3: &str = r#"
INSERT INTO nodes_fts(nodes_fts, rank) VALUES ('rank', 'bm25(5.0, 1.0, 2.0)');
"#;

// Consecutive edits of one entry by one actor share a change set, so autosave
// and multi-step AI edits stay one undo step.
const V4: &str = r#"
ALTER TABLE change_sets ADD COLUMN coalesce_key TEXT;
"#;

// Document frequency per term, to ignore words that occur nearly everywhere.
const V5: &str = r#"
CREATE VIRTUAL TABLE nodes_fts_vocab USING fts5vocab(nodes_fts, 'row');
"#;

// Lets graph snapshots read titles without decrypting every note body.
const V6: &str = r#"
CREATE INDEX nodes_graph_idx ON nodes(id, title, kind, reviewed, updated_at, created_by)
    WHERE deleted_at IS NULL;
"#;

// References to files on the Mac. The bookmark finds a file again after it moved.
const V7: &str = r#"
CREATE TABLE file_links (
    id              TEXT PRIMARY KEY,
    node_id         TEXT NOT NULL REFERENCES nodes(id),
    path            TEXT NOT NULL,
    label           TEXT NOT NULL,
    bookmark        BLOB,
    approved_for_ai INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    created_by      TEXT NOT NULL REFERENCES actors(id),
    deleted_at      INTEGER
);
CREATE INDEX file_links_node_idx ON file_links(node_id);
"#;

// Titles compared by Unicode case, which `NOCASE` does not do: `bm_fold` is
// registered on every connection (`store::register_functions`). And lists that
// otherwise go through all entries: templates and pages by kind, what is unreviewed.
const V10: &str = r#"
CREATE INDEX nodes_title_fold_idx ON nodes(bm_fold(title)) WHERE deleted_at IS NULL;
CREATE INDEX nodes_kind_title_idx ON nodes(kind, title COLLATE NOCASE) WHERE deleted_at IS NULL;
CREATE INDEX nodes_unreviewed_idx ON nodes(updated_at) WHERE deleted_at IS NULL AND reviewed = 0;
"#;

// Every distinct content a skill had, and which of them the user reviewed. Outside
// the undo history: a log of versions, not a change.
const V12: &str = r#"
CREATE TABLE skill_versions (
    node_id     TEXT NOT NULL REFERENCES nodes(id),
    version     INTEGER NOT NULL,
    hash        TEXT NOT NULL,
    description TEXT NOT NULL,
    body        TEXT NOT NULL,
    files       TEXT NOT NULL DEFAULT '[]', -- attachment ids, JSON
    saved_at    INTEGER NOT NULL,
    saved_by    TEXT NOT NULL REFERENCES actors(id),
    reviewed_at INTEGER,
    PRIMARY KEY (node_id, version)
) WITHOUT ROWID;
"#;

// A skill an AI changed before this update has no reviewed version to fall back to;
// it behaves as before until the user reviews it.
fn backfill_skill_versions(conn: &Connection) -> rusqlite::Result<()> {
    let mut select = conn.prepare(
        "SELECT id, body, props, reviewed, updated_at, updated_by FROM nodes
         WHERE kind = 'skill' AND deleted_at IS NULL",
    )?;
    type Row = (String, String, Option<String>, bool, i64, String);
    let skills: Vec<Row> = select
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut files = conn.prepare(
        "SELECT id, filename, blob_id FROM attachments
         WHERE node_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id",
    )?;
    for (id, body, props, reviewed, at, by) in skills {
        let description = props
            .and_then(|p| serde_json::from_str::<serde_json::Value>(&p).ok())
            .and_then(|p| p.get("description")?.as_str().map(str::to_string))
            .unwrap_or_default();
        let found: Vec<(String, String, String)> = files
            .query_map([&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let pairs: Vec<(&str, &str)> = found.iter().map(|f| (f.1.as_str(), f.2.as_str())).collect();
        let hash = crate::skills::skill_hash(&description, &body, &pairs);
        let ids: Vec<&str> = found.iter().map(|f| f.0.as_str()).collect();
        conn.execute(
            "INSERT INTO skill_versions
             (node_id, version, hash, description, body, files, saved_at, saved_by, reviewed_at)
             VALUES (?1, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                id,
                hash,
                description,
                body,
                serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into()),
                at,
                by,
                reviewed.then_some(at)
            ],
        )?;
    }
    Ok(())
}

// Upkeep, all view state outside the undo history:
// - how often an entry was read in full, and when and by whom last;
// - when the user last confirmed an entry is still current despite its paths;
// - the folder a project's paths are relative to, which only the user sets;
// - since when reads are counted, so entries do not look unread before that.
const V11: &str = r#"
CREATE TABLE node_stats (
    node_id      TEXT PRIMARY KEY REFERENCES nodes(id),
    reads        INTEGER NOT NULL DEFAULT 0,
    last_read_at INTEGER,
    last_read_by TEXT REFERENCES actors(id),
    checked_at   INTEGER
) WITHOUT ROWID;
CREATE TABLE project_folders (
    project_id TEXT PRIMARY KEY REFERENCES projects(id),
    path       TEXT NOT NULL,
    set_at     INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE vault_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
INSERT INTO vault_meta (key, value) VALUES ('reads_since', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
"#;

// Entries the user wants at hand. View state, so not part of the undo history.
const V9: &str = r#"
CREATE TABLE favorites (
    node_id    TEXT PRIMARY KEY REFERENCES nodes(id),
    created_at INTEGER NOT NULL
) WITHOUT ROWID;
"#;

// Documentation: a page is an entry of kind `doc` with a place in a project's tree.
// A source is a folder or file that pages mirror; those pages stay read-only.
const V8: &str = r#"
CREATE TABLE doc_sources (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    path       TEXT NOT NULL,
    bookmark   BLOB,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL REFERENCES actors(id),
    deleted_at INTEGER
);
CREATE TABLE doc_pages (
    node_id     TEXT PRIMARY KEY REFERENCES nodes(id),
    project_id  TEXT NOT NULL REFERENCES projects(id),
    parent_id   TEXT REFERENCES nodes(id),
    sort        INTEGER NOT NULL DEFAULT 0,
    source_id   TEXT REFERENCES doc_sources(id),
    source_path TEXT,
    source_hash TEXT
) WITHOUT ROWID;
CREATE INDEX doc_pages_project_idx ON doc_pages(project_id, parent_id, sort);
CREATE UNIQUE INDEX doc_pages_source_idx ON doc_pages(source_id, source_path)
    WHERE source_id IS NOT NULL;
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_backfills_skill_versions() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::store::register_functions(&conn).unwrap();
        for (i, (sql, data)) in MIGRATIONS[..11].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            if let Some(step) = data {
                step(&conn).unwrap();
            }
            conn.pragma_update(None, "user_version", i as u32 + 1).unwrap();
        }
        conn.execute(
            "INSERT INTO actors (id, kind, name, created_at) VALUES ('a', 'user', 'U', 1)",
            [],
        )
        .unwrap();
        for (id, body, reviewed) in [("r", "B1", 1), ("u", "B2", 0)] {
            conn.execute(
                "INSERT INTO nodes (id, title, body, kind, props, reviewed, created_at, updated_at,
                 created_by, updated_by) VALUES (?1, ?1, ?2, 'skill', '{\"description\":\"D\"}', ?3, 5, 7, 'a', 'a')",
                rusqlite::params![id, body, reviewed],
            )
            .unwrap();
        }
        migrate(&mut conn).unwrap();
        let row = |id: &str| -> (i64, String, Option<i64>, i64, String) {
            conn.query_row(
                "SELECT version, hash, reviewed_at, saved_at, saved_by FROM skill_versions WHERE node_id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap()
        };
        let (v, hash, reviewed_at, saved_at, by) = row("r");
        assert_eq!((v, reviewed_at, saved_at, by.as_str()), (1, Some(7), 7, "a"));
        assert_eq!(hash, crate::skills::skill_hash("D", "B1", &[]));
        let (v, hash, reviewed_at, ..) = row("u");
        assert_eq!((v, reviewed_at), (1, None));
        assert_eq!(hash, crate::skills::skill_hash("D", "B2", &[]));
    }
}
