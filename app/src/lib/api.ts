// Typed bridge to the Rust commands (app/src-tauri/src/commands.rs).
// Field names mirror the serde output of bm-core (snake_case).
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { decodeGraph } from './graph-wire.ts';

export type Id = string;

export interface Node {
  id: Id;
  title: string;
  body: string;
  kind: string;
  props: unknown | null;
  reviewed: boolean;
  rev: number;
  tags: string[];
  created_at: number;
  updated_at: number;
  created_by: Id;
  updated_by: Id;
  deleted_at: number | null;
}

export type EdgeOrigin = 'manual' | 'wikilink' | 'ai' | 'suggestion';

export interface Edge {
  id: Id;
  src: Id;
  dst: Id;
  relation: string;
  weight: number;
  note: string | null;
  origin: EdgeOrigin;
  created_at: number;
  created_by: Id;
  deleted_at: number | null;
}

export interface Project {
  id: Id;
  parent_id: Id | null;
  name: string;
  description: string;
  color: string | null;
  icon: string | null;
  sort: number;
  created_at: number;
  created_by: Id;
  deleted_at: number | null;
}

export interface ProjectSummary {
  project: Project;
  node_count: number;
  /** Folder on the Mac that paths in its entries refer to; subprojects use their parent's. */
  folder?: string | null;
}

export interface NodeBrief {
  id: Id;
  title: string;
  kind: string;
}

export interface EdgeView {
  edge: Edge;
  other: NodeBrief;
}

export interface NodeDetail {
  node: Node;
  projects: { id: Id; name: string }[];
  outgoing: EdgeView[];
  incoming: EdgeView[];
  attachments: Attachment[];
  file_links: Omit<FileLinkStatus, 'exists' | 'is_dir'>[];
  /** A documentation page that mirrors a file and can only be changed there. */
  read_only: boolean;
  /** Full reads by AI clients and the user; `null` if never since reads are counted. */
  reads?: ReadStats | null;
  /** Paths it names that are gone or changed since, within its projects' folders. */
  path_issues?: PathIssue[];
}

export interface ReadStats {
  count: number;
  last_at: number;
  last_by: string;
}

export interface PathIssue {
  path: string;
  /** Gone; otherwise changed after the entry was last edited. */
  missing: boolean;
}

export interface OutdatedEntry {
  node: NodeBrief;
  issues: PathIssue[];
}

export interface MissingLink {
  title: string;
  sources: NodeBrief[];
}

export interface Unread {
  /** Since when reads are counted. */
  since: number;
  entries: NodeBrief[];
}

export interface TagCount {
  tag: string;
  count: number;
}

export interface Actor {
  id: Id;
  kind: 'user' | 'ai';
  name: string;
  color: string | null;
  created_at: number;
}

export interface ProjectDeletePreview {
  subprojects: number;
  entries_only_here: number;
  entries_elsewhere: number;
  documents: number;
}

export interface DocPage {
  node: NodeBrief;
  parent: Id | null;
  depth: number;
  read_only: boolean;
  source_path: string | null;
  reviewed: boolean;
  updated_at: number;
  tags: string[];
}

export interface DocSource {
  id: Id;
  project_id: Id;
  path: string;
  created_at: number;
  pages: number;
}

export interface DocSyncStatus {
  changed: number;
  skipped: number;
  unreachable: string[];
}

export interface FileLinkStatus {
  id: Id;
  node_id: Id;
  path: string;
  label: string;
  approved_for_ai: boolean;
  exists: boolean;
  is_dir: boolean;
}

export const TEMPLATE_KIND = 'template';

export interface TemplateInfo {
  node: NodeBrief;
  slug: string;
  body: string;
  arguments: string[];
  projects: { id: Id; name: string }[];
  reviewed: boolean;
}

export const SKILL_KIND = 'skill';

/** Where an imported skill came from. */
export interface SkillSource {
  url: string;
  repo: string;
  path: string;
  revision: string;
  imported_at: number;
}

/** Instructions an AI loads by itself when a task fits; its files are the entry's attachments. */
export interface SkillInfo {
  node: NodeBrief;
  slug: string;
  description: string;
  body: string;
  files: Attachment[];
  projects: { id: Id; name: string }[];
  reviewed: boolean;
  source: SkillSource | null;
  /** Written into the skill folders of connected tools as it is, files and all. */
  on_disk: boolean;
  updated_at: number;
  /** Of what the skill holds now: description, body and file paths. */
  hash: string;
  version: number;
  /** The last reviewed version, while the content now is unreviewed and differs from it. */
  approved: SkillVersion | null;
  /** Always false from the app. */
  pending: boolean;
}

/** One content a skill had. */
export interface SkillVersion {
  version: number;
  hash: string;
  description: string;
  body: string;
  files: Attachment[];
  saved_at: number;
  saved_by: string;
  reviewed_at: number | null;
}

/** Creates a skill when `id` is null. `projects` replaces the skill's projects. */
export interface SkillInput {
  id: Id | null;
  title: string;
  description: string;
  body: string;
  projects: Id[];
}

export interface SkillFilePreview {
  path: string;
  size: number;
}

export interface SkillCandidate {
  /** The skill's folder in the repo. */
  path: string;
  name: string;
  description: string;
  body: string;
  files: SkillFilePreview[];
  /** All of it in bytes, SKILL.md included. */
  size: number;
  /** The skill an import would update. */
  existing: Id | null;
}

export interface SkillImportPreview {
  url: string;
  repo: string;
  revision: string;
  skills: SkillCandidate[];
}

export interface TrashedNode {
  node: NodeBrief;
  deleted_at: number;
}

export interface Attachment {
  id: Id;
  node_id: Id;
  filename: string;
  mime: string;
  size: number;
  blob_id: string;
  created_at: number;
  created_by: Id;
}

export interface GraphNode {
  id: Id;
  title: string;
  kind: string;
  reviewed: boolean;
  updated_at: number;
  created_by: Id;
  projects: Id[];
  tags: string[];
  degree: number;
  /** PageRank within the view; sums to about 1. */
  rank: number;
  /** Topic cluster within the view; 0 is the largest. */
  cluster: number;
  x: number | null;
  y: number | null;
  pinned: boolean;
}

export interface GraphEdge {
  id: Id;
  src: Id;
  dst: Id;
  relation: string;
  origin: EdgeOrigin;
}

export interface GraphSnapshot {
  view: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SearchHit {
  node: NodeBrief;
  snippet: string;
  score: number;
  /** Found by meaning, not only by words. */
  semantic: boolean;
}

export interface Similar {
  node: NodeBrief;
  score: number;
  likely_duplicate: boolean;
}

export interface ModelStatus {
  state: 'missing' | 'downloading' | 'ready';
  downloaded: number;
  size: number;
  error: string | null;
  indexed: number;
  total: number;
}

export interface ChangeSetInfo {
  id: Id;
  actor: Id;
  actor_name: string;
  client: string | null;
  tool: string | null;
  summary: string;
  at: number;
  reverted_by: Id | null;
  revisions: number;
}

export interface RecentChange {
  change_set: ChangeSetInfo;
  nodes: NodeBrief[];
}

export interface NodeRevision {
  change_set: Id;
  actor_name: string;
  at: number;
  rev: number;
  before: Node | null;
  after: Node | null;
}

export interface Settings {
  auto_lock_minutes: number;
  lock_on_sleep: boolean;
  lock_on_screen_lock: boolean;
  auto_backup: boolean;
  theme: 'system' | 'light' | 'dark';
  quick_capture: boolean;
  auto_update: boolean;
  /** A second place for the backups; only `chooseBackupCopy` changes it. */
  backup_copy: string | null;
  /** Where the password is asked for when an AI client finds the vault locked. */
  unlock_prompt: 'center' | 'menu_bar';
}

export interface AvailableUpdate {
  version: string;
  notes: string | null;
}

export interface BackupInfo {
  name: string;
  at: number;
  size: number;
}

export interface ExportSummary {
  folder: string;
  entries: number;
  attachments: number;
  failed_attachments: string[];
}

export type ImportSkipReason = 'too_large' | 'not_text' | 'too_many' | 'same_title' | 'long_title';

/** What importing a folder brings, or brought, in. */
export interface ImportSummary {
  folder: string;
  entries: number;
  projects: number;
  links: number;
  /** Left out since the vault has an entry of that title. */
  existing: number;
  /** The first files left out for another reason. */
  skipped: { path: string; reason: ImportSkipReason }[];
  skipped_count: number;
  /** Undoes the import. */
  change_set: Id | null;
}

export interface CopyStatus {
  folder: string;
  /** A drive may be unplugged. */
  reachable: boolean;
  newest: number | null;
  error: string | null;
}

export interface BackupStatus {
  running: boolean;
  error: string | null;
  backups: BackupInfo[];
  copy: CopyStatus | null;
}

export interface Status {
  state: 'none' | 'locked' | 'unlocked';
  capture_shortcut_blocked: boolean;
  touch_id_enrolled: boolean;
  biometry_available: boolean;
  user_name: string | null;
  settings: Settings;
  /** The AI client waiting for the password, while its window is open. */
  unlock_request: string | null;
}

export interface ApiError {
  code: string;
  message: string;
  candidates?: NodeBrief[];
}

export type Scope = 'read' | 'write' | 'delete';

export interface AiClient {
  id: Id;
  name: string;
  scopes: Scope[];
  projects: Id[];
  created_at: number;
  last_seen_at: number | null;
  /** After this, the token no longer works. */
  expires_at?: number | null;
}

export interface McpInfo {
  url: string;
  running: boolean;
  error: string | null;
  bridge_path: string;
  bridge_exists: boolean;
  clients: AiClient[];
  /** The memory rule to paste into an AI client's own instructions. */
  rule: string;
  rule_read_only: string;
}

export type IntegrationTarget = 'claude_code' | 'claude_desktop' | 'cursor' | 'codex' | 'antigravity';

export interface Integration {
  target: IntegrationTarget;
  name: string;
  installed: boolean;
  configured: boolean;
  available: boolean;
  unavailable_reason: string | null;
  /** Where the memory rule goes; null when it is pasted by hand. */
  rule_file: string | null;
  rule: boolean;
  /** Where the tool finds Brainmatter's commands and skills; null when it reads no skill folder. */
  skills_dir: string | null;
  /** Brainmatter keeps that folder in step with what the tool may see. */
  skill_menu: boolean;
  /** How many commands and skills of Brainmatter are there. */
  skills: number;
}

export type BodyEdit = { mode: 'replace' | 'append' | 'prepend'; text: string };

export interface NewNode {
  title: string;
  body?: string;
  kind?: string;
  tags?: string[];
  projects?: Id[];
}

export interface NodePatch {
  title?: string;
  body?: BodyEdit;
  kind?: string;
  tags_add?: string[];
  tags_remove?: string[];
  reviewed?: boolean;
}

export interface SearchOptions {
  project?: Id | null;
  include_subprojects?: boolean;
  kinds?: string[];
  tags?: string[];
  limit?: number;
}

export type DomainEvent =
  | { type: 'node_upserted'; id: Id }
  | { type: 'node_deleted'; id: Id }
  | { type: 'edge_upserted'; id: Id; src: Id; dst: Id }
  | { type: 'edge_deleted'; id: Id; src: Id; dst: Id }
  | { type: 'project_upserted'; id: Id }
  | { type: 'project_deleted'; id: Id }
  | { type: 'membership_changed'; project: Id; node: Id; member: boolean }
  | { type: 'change_set_committed'; id: Id; actor: Id; summary: string }
  | { type: 'index_updated'; indexed: number; total: number };

/** When something was created: UUIDv7 ids start with the time in ms. */
export function createdAt(id: Id): number {
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

export function isApiError(e: unknown): e is ApiError {
  return typeof e === 'object' && e !== null && 'code' in e && 'message' in e;
}

export function errorMessage(e: unknown): string {
  return isApiError(e) ? e.message : String(e);
}

const call = <T>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);

type GraphData = ArrayBuffer | Uint8Array | GraphSnapshot;
const readGraph = (g: GraphData) => (g instanceof ArrayBuffer || g instanceof Uint8Array ? decodeGraph(g) : g);

export const api = {
  // session
  status: () => call<Status>('session_status'),
  createVault: (password: string, name: string) => call<string>('create_vault', { password, name }),
  unlockPassword: (password: string) => call<void>('unlock_password', { password }),
  /** Asks for the folder; `false` if the user cancels. */
  adoptBackup: (password: string) => call<boolean>('adopt_backup', { password }),
  unlockRecovery: (key: string) => call<void>('unlock_recovery', { key }),
  unlockTouchId: () => call<void>('unlock_touch_id'),
  enrollTouchId: () => call<void>('enroll_touch_id'),
  disableTouchId: () => call<void>('disable_touch_id'),
  changePassword: (current: string, password: string) => call<void>('change_password', { current, password }),
  rotateRecoveryKey: (current: string) => call<string>('rotate_recovery_key', { current }),
  lock: () => call<void>('lock'),
  getSettings: () => call<Settings>('get_settings'),
  updateSettings: (settings: Settings) => call<Settings>('update_settings', { settings }),
  touch: () => call<void>('touch'),

  appVersion: () => call<string>('app_version'),
  checkUpdate: () => call<AvailableUpdate | null>('check_update'),
  installUpdate: () => call<void>('install_update'),
  hideCapture: () => call<void>('hide_capture'),
  showMainWindow: () => call<void>('show_main_window'),
  /** Closes the menu bar panel; `giveBack` returns the focus to the app used before. */
  hideTray: (giveBack: boolean) => call<void>('hide_tray', { giveBack }),
  /** From the menu bar panel: the main window, showing an entry or a panel. */
  openInMain: (target: OpenTarget) => call<void>('open_in_main', { entry: target.entry ?? null, panel: target.panel ?? null }),
  toggleCapture: () => call<void>('toggle_capture'),
  /** The user turned down an AI client's request for the password; closes its window. */
  dismissUnlockRequest: () => call<void>('dismiss_unlock_request'),
  hideUnlockPrompt: () => call<void>('hide_unlock_prompt'),

  // backups
  backupStatus: () => call<BackupStatus>('backup_status'),
  backupNow: () => call<BackupInfo>('backup_now'),
  /** Asks for the folder; nothing back if the user cancels. */
  chooseBackupCopy: () => call<BackupStatus | null>('choose_backup_copy'),
  removeBackupCopy: () => call<BackupStatus>('remove_backup_copy'),
  exportMarkdown: (password: string) => call<ExportSummary | null>('export_markdown', { password }),
  /** Asks for a folder; nothing back if the user cancels. */
  importPreview: () => call<ImportSummary | null>('import_preview'),
  /** Imports the folder of the last preview. */
  importMarkdown: () => call<ImportSummary>('import_markdown'),
  restoreBackup: (name: string, password: string) =>call<void>('restore_backup', { name, password }),

  // AI clients
  mcpInfo: () => call<McpInfo>('mcp_info'),
  createClient: (name: string, scopes: Scope[], projects: Id[], expiresInDays: number | null = null) =>
    call<{ client: AiClient; token: string }>('create_client', { name, scopes, projects, expiresInDays }),
  revokeClient: (id: Id) => call<void>('revoke_client', { id }),
  integrations: () => call<Integration[]>('integrations'),
  connectIntegration: (
    target: IntegrationTarget,
    scopes: Scope[],
    projects: Id[],
    memory: boolean,
    skillMenu: boolean,
  ) => call<AiClient>('connect_integration', { target, scopes, projects, memory, skillMenu }),
  setMemoryRule: (target: IntegrationTarget, on: boolean) => call<void>('set_memory_rule', { target, on }),
  setSkillMenu: (target: IntegrationTarget, on: boolean) => call<void>('set_skill_menu', { target, on }),

  // data
  projects: () => call<ProjectSummary[]>('projects'),
  createProject: (name: string, parent: Id | null = null) =>
    call<Project>('create_project', { input: { name, parent } }),
  renameProject: (id: Id, name: string) => call<Project>('rename_project', { id, name }),
  moveProject: (id: Id, parent: Id | null, position: number) => call<void>('move_project', { id, parent, position }),
  projectDeletePreview: (id: Id) => call<ProjectDeletePreview>('project_delete_preview', { id }),
  deleteProject: (id: Id, withEntries: boolean) => call<number>('delete_project', { id, withEntries }),
  addToProject: (project: Id, nodes: Id[]) => call<number>('add_to_project', { project, nodes }),
  removeFromProject: (project: Id, nodes: Id[]) => call<number>('remove_from_project', { project, nodes }),
  // Binary from the app (see graph-wire.ts), plain objects from the mock.
  graph: (project: Id | null) => call<GraphData>('graph', { project }).then(readGraph),
  /** Of `ids`, what is in the view now and their links within it (see graph-part.ts). */
  graphPart: (project: Id | null, ids: Id[]) => call<GraphData>('graph_part', { project, ids }).then(readGraph),
  saveLayout: (view: string, positions: { node: Id; x: number; y: number; pinned: boolean }[]) =>
    call<void>('save_layout', { view, positions }),
  nodeDetail: (id: Id) => call<NodeDetail>('node_detail', { id }),
  search: (text: string, opts: SearchOptions = {}) =>
    call<SearchHit[]>('search', {
      query: {
        text,
        project: opts.project ?? null,
        include_subprojects: opts.include_subprojects ?? true,
        kinds: opts.kinds ?? [],
        tags: opts.tags ?? [],
        limit: opts.limit ?? 20,
      },
    }),
  modelStatus: () => call<ModelStatus>('model_status'),
  downloadModel: () => call<void>('download_model'),
  removeModel: () => call<void>('remove_model'),
  linkSuggestions: (id: Id) => call<Similar[]>('link_suggestions', { id }),
  dismissSuggestion: (a: Id, b: Id) => call<void>('dismiss_suggestion', { a, b }),
  acceptSuggestion: (src: Id, dst: Id) => call<Edge>('accept_suggestion', { src, dst }),
  mergeNodes: (keep: Id, others: Id[]) => call<Node>('merge_nodes', { keep, others }),
  orphans: (limit = 200) => call<NodeBrief[]>('orphans', { limit }),
  unreviewed: (limit = 200) => call<NodeBrief[]>('unreviewed', { limit }),
  unread: (limit = 200) => call<Unread>('unread', { limit }),
  outdated: (limit = 200) => call<OutdatedEntry[]>('outdated', { limit }),
  missingLinks: (limit = 200) => call<MissingLink[]>('missing_links', { limit }),
  confirmCurrent: (id: Id) => call<void>('confirm_current', { id }),
  chooseProjectFolder: (project: Id) => call<string | null>('choose_project_folder', { project }),
  clearProjectFolder: (project: Id) => call<void>('clear_project_folder', { project }),
  projectContext: (project: Id) => call<string>('project_context', { project }),
  addAttachment: async (node: Id, file: File) => {
    // See parse_attachment in commands.rs.
    const meta = new TextEncoder().encode(JSON.stringify({ node, filename: file.name, mime: file.type || null }));
    const body = new Uint8Array(4 + meta.length + file.size);
    new DataView(body.buffer).setUint32(0, meta.length, true);
    body.set(meta, 4);
    body.set(new Uint8Array(await file.arrayBuffer()), 4 + meta.length);
    return invoke<Attachment>('add_attachment', body);
  },
  attachmentData: (id: Id) => call<ArrayBuffer>('attachment_data', { id }),
  deleteAttachment: (id: Id) => call<void>('delete_attachment', { id }),
  exportAttachment: (id: Id) => call<boolean>('export_attachment', { id }),
  createNode: (input: NewNode) => call<Node>('create_node', { input }),
  updateNode: (id: Id, patch: NodePatch) => call<Node>('update_node', { id, patch }),
  deleteNode: (id: Id) => call<void>('delete_node', { id }),
  favorites: () => call<NodeBrief[]>('favorites'),
  setFavorite: (id: Id, favorite: boolean) => call<void>('set_favorite', { id, favorite }),
  tagCounts: () => call<TagCount[]>('tag_counts'),
  actors: () => call<Actor[]>('actors'),
  docTree: (project: Id) => call<DocPage[]>('doc_tree', { project }),
  createDocPage: (project: Id, title: string, parent: Id | null = null) => call<Node>('create_doc_page', { project, title, parent }),
  placeDocPage: (id: Id, parent: Id | null, position: number) => call<void>('place_doc_page', { id, parent, position }),
  docSources: (project: Id) => call<DocSource[]>('doc_sources', { project }),
  addDocSource: (project: Id, folder: boolean) => call<unknown>('add_doc_source', { project, folder }),
  syncDocSources: (project: Id) => call<DocSyncStatus>('sync_doc_sources', { project }),
  removeDocSource: (id: Id) => call<void>('remove_doc_source', { id }),
  fileLinks: (node: Id) => call<FileLinkStatus[]>('file_links', { node }),
  linkFiles: (node: Id, folders: boolean) => call<number>('link_files', { node, folders }),
  setFileLinkApproved: (id: Id, approved: boolean) => call<void>('set_file_link_approved', { id, approved }),
  deleteFileLink: (id: Id) => call<void>('delete_file_link', { id }),
  revealFile: (id: Id) => call<void>('reveal_file', { id }),
  openFile: (id: Id) => call<void>('open_file', { id }),
  templates: () => call<TemplateInfo[]>('templates'),
  skills: () => call<SkillInfo[]>('skills'),
  saveSkill: (input: SkillInput) => call<SkillInfo>('save_skill', { input }),
  setSkillOnDisk: (id: Id, on: boolean) => call<SkillInfo>('set_skill_on_disk', { id, on }),
  /** Reads only the SKILL.md files of a GitHub repo, folder or file. */
  previewSkillImport: (url: string) => call<SkillImportPreview>('preview_skill_import', { url }),
  /** New skills go into `projects`; those already here keep theirs. */
  importSkills: (url: string, revision: string, paths: string[], projects: Id[]) =>
    call<SkillInfo[]>('import_skills', { url, revision, paths, projects }),
  trash: (limit = 500) => call<TrashedNode[]>('trash', { limit }),
  restoreNode: (id: Id) => call<Node>('restore_node', { id }),
  purgeNode: (id: Id) => call<void>('purge_node', { id }),
  link: (src: Id, dst: Id, relation?: string) =>
    call<Edge>('link', { input: { src, dst, relation: relation ?? null } }),
  unlink: (src: Id, dst: Id, relation?: string) =>
    call<Edge[]>('unlink', { src, dst, relation: relation ?? null }),
  changeSets: (limit = 50) => call<ChangeSetInfo[]>('change_sets', { limit }),
  recentChanges: (limit = 100) => call<RecentChange[]>('recent_changes', { limit }),
  nodeHistory: (id: Id) => call<NodeRevision[]>('node_history', { id }),
  revert: (changeSet: Id) => call<unknown>('revert', { changeSet }),
};

export function onDomainEvent(cb: (e: DomainEvent) => void): Promise<UnlistenFn> {
  return listen<DomainEvent>('bm:event', (e) => cb(e.payload));
}

export function onSession(cb: (s: Status) => void): Promise<UnlistenFn> {
  return listen<Status>('bm:session', (e) => cb(e.payload));
}

export function onModel(cb: (m: ModelStatus) => void): Promise<UnlistenFn> {
  return listen<ModelStatus>('bm:model', (e) => cb(e.payload));
}

export function onUpdateAvailable(cb: (u: AvailableUpdate) => void): Promise<UnlistenFn> {
  return listen<AvailableUpdate>('bm:update-available', (e) => cb(e.payload));
}

export function onUpdateProgress(cb: (p: { downloaded: number; total: number | null }) => void): Promise<UnlistenFn> {
  return listen<{ downloaded: number; total: number | null }>('bm:update-progress', (e) => cb(e.payload));
}

export function onCaptureOpen(cb: () => void): Promise<UnlistenFn> {
  return listen('bm:capture-open', () => cb());
}

export function onTrayOpen(cb: () => void): Promise<UnlistenFn> {
  return listen('bm:tray-open', () => cb());
}

export function onUnlockOpen(cb: () => void): Promise<UnlistenFn> {
  return listen('bm:unlock-open', () => cb());
}

/** What the menu bar panel asks the main window to show. */
export interface OpenTarget {
  entry?: Id;
  panel?: 'activity';
}

export function onOpen(cb: (target: OpenTarget) => void): Promise<UnlistenFn> {
  return listen<OpenTarget>('bm:open', (e) => cb(e.payload));
}

export function onResync(cb: () => void): Promise<UnlistenFn> {
  return listen('bm:resync', () => cb());
}
