//! Brainmatter core: domain model, encrypted storage, graph, search.
//!
//! This crate has no UI or network dependencies; the Tauri app and the MCP
//! server are thin layers on top of it.

pub mod backups;
pub mod blobs;
pub mod brief;
pub mod docs;
pub mod engine;
pub mod error;
pub mod events;
pub mod ids;
pub mod import;
pub mod mirror;
pub mod model;
pub mod paths;
pub mod semantic;
pub mod skills;
pub mod store;
pub mod templates;
pub mod time;
pub mod vault;
pub mod wikilinks;
pub mod wire;

pub use engine::{Engine, clean_tags};
pub use error::{CoreError, Result};
pub use events::Event;
pub use store::{Db, DbKey, StoreError};
pub use vault::{Vault, VaultError, VaultKeys};
