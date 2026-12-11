// In-memory stand-in for the Rust backend, used when the UI runs in a plain
// browser (`bun run dev`, Playwright). Loaded only in dev builds outside Tauri.
// `?mock=fresh` starts without a vault to exercise onboarding.
import { mockIPC } from '@tauri-apps/api/mocks';
import { emit } from '@tauri-apps/api/event';
import type {
  AiClient,
  ChangeSetInfo,
  DomainEvent,
  Edge,
  FileLinkStatus,
  GraphSnapshot,
  Attachment,
  MissingLink,
  ModelStatus,
  Node,
  NodeBrief,
  NodeDetail,
  OutdatedEntry,
  PathIssue,
  Project,
  ProjectSummary,
  ReadStats,
  SearchHit,
  Settings,
  SkillInfo,
  SkillVersion,
  SkillSource,
  Status,
} from './api';
import { t } from './i18n';
import { parseSkillAddress, skillSlug, type SkillAddress } from './skills';

type Args = Record<string, any>;

const USER = 'actor-user';
let seq = 0;
// Like the real ids, these start with the time. The demo data is spread over
// the past weeks so that the time slider has something to show.
const SEED_START = Date.now() - 40 * 86_400_000;
let seeding = true;
const id = () => {
  seq++;
  const hex = Math.floor(seeding ? SEED_START + seq * 86_400_000 : Date.now()).toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${seq.toString(16).padStart(12, '0')}`;
};
const now = () => Date.now();

const nodes = new Map<string, Node>();
const edges = new Map<string, Edge>();
const projects = new Map<string, Project>();
const members = new Set<string>(); // `${project}|${node}`
const layouts = new Map<string, { x: number; y: number; pinned: boolean }>(); // `${view}|${node}`
const changeSets: ChangeSetInfo[] = [];
const touched = new Map<string, string[]>(); // change set → node ids
const imported = new Map<string, string[]>(); // change set → projects an import made
let copiedAt: number | null = null;

function backupStatus() {
  const copy = settings.backup_copy ? { folder: settings.backup_copy, reachable: true, newest: copiedAt, error: null } : null;
  return { running: false, error: null, backups, copy };
}

function importSummary(changeSet: string | null) {
  return {
    folder: 'Obsidian',
    entries: 3,
    projects: 2,
    links: 0,
    existing: 1,
    skipped: [{ path: 'Anhänge/Protokoll.md', reason: 'too_large' }],
    skipped_count: 1,
    change_set: changeSet,
  };
}
const clients: AiClient[] = [];

// Upkeep: reads, project folders and which files the mock pretends are gone or changed.
const reads = new Map<string, ReadStats>();
const checkedAt = new Map<string, number>();
const projectFolders = new Map<string, string>();
const GONE_FILES = new Set(['app/src-tauri/src/lock.rs']);
const CHANGED_FILES = new Set(['app/src-tauri/src/session.rs']);
let readsSince = 0;

let state: Status['state'] = new URLSearchParams(location.search).get('mock') === 'fresh' ? 'none' : 'locked';
let touchId = state === 'locked';
let userName = 'Alex';
let settings: Settings = { auto_lock_minutes: 60, lock_on_sleep: true, lock_on_screen_lock: false, auto_backup: true, theme: 'system', quick_capture: true, auto_update: true, backup_copy: null, unlock_prompt: 'center' };
const DAY = 86_400_000;
const backups = [1, 2, 9].map((days) => ({ name: `backup-${now() - days * DAY}.db`, at: now() - days * DAY, size: 2_400_000 - days * 40_000 }));

interface MockDoc {
  node: string;
  project: string;
  parent: string | null;
  sort: number;
  source: string | null;
  path: string | null;
}
const docs: MockDoc[] = [];
const docSources: { id: string; project_id: string; path: string; created_at: number }[] = [];

function addDoc(project: string, title: string, body: string, parent: string | null = null, source: string | null = null, path: string | null = null) {
  const node = createNode({ title, body, kind: 'doc', projects: [project] });
  docs.push({ node: node.id, project, parent, sort: docs.filter((d) => d.project === project && d.parent === parent).length, source, path });
  return node;
}

function docTree(project: string) {
  const live = docs.filter((d) => d.project === project && !nodes.get(d.node)?.deleted_at);
  const ids = new Set(live.map((d) => d.node));
  const out: unknown[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const d of live.filter((x) => (x.parent && ids.has(x.parent) ? x.parent : null) === parent).sort((a, b) => a.sort - b.sort)) {
      const n = nodes.get(d.node)!;
      out.push({ node: { id: n.id, title: n.title, kind: n.kind }, parent, depth, read_only: !!d.source, source_path: d.path, reviewed: n.reviewed, updated_at: n.updated_at, tags: [...n.tags] });
      visit(d.node, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

const favorites = new Set<string>();
let updateChecks = 0;
const fileLinks: FileLinkStatus[] = [];
const MODEL_BYTES = 487_724_985;
let modelState: ModelStatus['state'] = 'missing';
let modelBytes = 0;
const dismissed = new Set<string>();
/**
 * The demo vault's titles that differ between the languages, so that screenshots
 * of the English interface show English entries. Error messages stay German.
 */
const T = {
  core: t('Kern', 'Core'),
  life: t('Privat', 'Personal'),
  vault: t('Tresor', 'Vault'),
  palette: t('Command-Palette', 'Command palette'),
  layout: t('Graph-Layout', 'Graph layout'),
  hybrid: t('Hybrid-Suche', 'Hybrid search'),
  sourdough: t('Sauerteig', 'Sourdough'),
  starter: t('Sauerteig ansetzen', 'Starting a sourdough'),
  rye: t('Roggenbrot', 'Rye bread'),
  marathon: t('Marathon-Plan', 'Marathon plan'),
};
/** Stands in for the model: pairs of titles with a made-up similarity. */
const SIMILAR: [string, string, number][] = [
  [T.sourdough, T.starter, 0.95],
  ['Touch ID', 'SQLCipher', 0.9],
  ['Brainmatter', T.hybrid, 0.89],
  [T.layout, T.palette, 0.88],
];

/** Kept out of the graph and the project counts, and deleted with their project. */
const isDocument = (kind: string) => kind === 'doc' || kind === 'template' || kind === 'skill';

const liveCount = () => [...nodes.values()].filter((n) => !n.deleted_at).length;
const modelStatus = (): ModelStatus => ({
  state: modelState,
  downloaded: modelBytes,
  size: MODEL_BYTES,
  error: null,
  indexed: modelState === 'ready' ? liveCount() : 0,
  total: liveCount(),
});

function downloadModel() {
  modelState = 'downloading';
  modelBytes = 0;
  emit('bm:model', modelStatus());
  const tick = setInterval(() => {
    modelBytes = Math.min(MODEL_BYTES, modelBytes + MODEL_BYTES / 12);
    if (modelBytes >= MODEL_BYTES) {
      clearInterval(tick);
      modelState = 'ready';
    }
    emit('bm:model', modelStatus());
  }, 120);
}

function linkSuggestions(nid: string) {
  const title = live(nid).title;
  const linked = (a: string, b: string) => [...edges.values()].some((e) => !e.deleted_at && ((e.src === a && e.dst === b) || (e.src === b && e.dst === a)));
  return SIMILAR.flatMap(([a, b, score]) => {
    const other = a === title ? b : b === title ? a : null;
    const n = [...nodes.values()].find((x) => !x.deleted_at && x.title === other);
    if (!n || linked(nid, n.id) || dismissed.has(`${nid}|${n.id}`) || dismissed.has(`${n.id}|${nid}`)) return [];
    return [{ node: { id: n.id, title: n.title, kind: n.kind }, score, likely_duplicate: score >= 0.925 }];
  });
}

/** Stands in for PageRank and Louvain: connected groups, largest first. */
function analytics(ids: string[], links: [string, string][]) {
  const root = new Map(ids.map((x) => [x, x]));
  const find = (x: string): string => (root.get(x) === x ? x : find(root.get(x)!));
  links.forEach(([a, b]) => root.set(find(a), find(b)));
  const groups = new Map<string, number>();
  ids.forEach((x) => groups.set(find(x), (groups.get(find(x)) ?? 0) + 1));
  const order = [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([g]) => g);
  const degree = new Map<string, number>();
  links.forEach((l) => l.forEach((x) => degree.set(x, (degree.get(x) ?? 0) + 1)));
  const total = ids.reduce((sum, x) => sum + (degree.get(x) ?? 0) + 1, 0);
  return (x: string) => ({ rank: ((degree.get(x) ?? 0) + 1) / total, cluster: order.indexOf(find(x)) });
}

const status = (): Status => ({
  state,
  capture_shortcut_blocked: new URLSearchParams(location.search).has('shortcutBlocked'),
  touch_id_enrolled: touchId,
  biometry_available: true,
  user_name: state === 'unlocked' ? userName : null,
  settings,
  // `?window=unlock`, or `?ask=Name` in any window, as if an AI client were waiting.
  unlock_request: state === 'locked' ? waitingClient() : null,
});

function waitingClient(): string | null {
  const params = new URLSearchParams(location.search);
  return params.get('ask') ?? (params.get('window') === 'unlock' ? 'Claude Code' : null);
}

function fail(code: string, message: string): never {
  throw { code, message };
}

function notify(...events: DomainEvent[]) {
  setTimeout(() => events.forEach((e) => emit('bm:event', e)), 30);
}

function record(
  summary: string,
  nodeIds: string[] = [],
  opts: { actor?: string; client?: string; ago?: number; reverted?: boolean } = {},
) {
  // Like the engine: repeated edits of one entry are one change set.
  const last = changeSets[0];
  if (last && !opts.ago && !last.reverted_by && last.summary === summary && summary.endsWith('bearbeitet') && last.client === (opts.client ?? null)) {
    last.at = now();
    return;
  }
  const cs: ChangeSetInfo = {
    id: id(),
    actor: opts.actor ? `actor-${opts.actor}` : USER,
    actor_name: opts.actor ?? userName,
    client: opts.client ?? null,
    tool: opts.client ? 'capture' : 'app',
    summary,
    at: now() - (opts.ago ?? 0),
    reverted_by: opts.reverted ? 'reverted' : null,
    revisions: Math.max(1, nodeIds.length),
  };
  changeSets.unshift(cs);
  touched.set(cs.id, nodeIds);
}

const live = (nid: string) => {
  const n = nodes.get(nid);
  if (!n || n.deleted_at) fail('not_found', t(`Eintrag „${nid}“ nicht gefunden`, `Entry “${nid}” not found`));
  return n;
};

const wikilinks = (body: string) => [...body.matchAll(/\[\[([^\]\n|#]+)/g)].map((m) => m[1].trim().toLowerCase());

function syncWikilinks(n: Node) {
  const wanted = new Set(
    wikilinks(n.body)
      .map((t) => [...nodes.values()].find((o) => !o.deleted_at && o.id !== n.id && o.title.toLowerCase() === t)?.id)
      .filter(Boolean) as string[],
  );
  for (const e of edges.values()) {
    if (e.src === n.id && e.origin === 'wikilink' && !e.deleted_at && !wanted.has(e.dst)) e.deleted_at = now();
  }
  for (const dst of wanted) {
    if (![...edges.values()].some((e) => e.src === n.id && e.dst === dst && !e.deleted_at)) addEdge(n.id, dst, 'mentions', 'wikilink');
  }
  // Backlinks from nodes that already mention this title.
  for (const o of nodes.values()) {
    if (o.id !== n.id && !o.deleted_at && wikilinks(o.body).includes(n.title.toLowerCase()) &&
      ![...edges.values()].some((e) => e.src === o.id && e.dst === n.id && !e.deleted_at)) {
      addEdge(o.id, n.id, 'mentions', 'wikilink');
    }
  }
}

function addEdge(src: string, dst: string, relation = 'related_to', origin: Edge['origin'] = 'manual'): Edge {
  const e: Edge = { id: id(), src, dst, relation, weight: 1, note: null, origin, created_at: now(), created_by: USER, deleted_at: null };
  edges.set(e.id, e);
  return e;
}

function createNode(input: Args, reviewed = true): Node {
  const title = String(input.title ?? '').trim();
  if (!title) fail('invalid', 'title must not be empty');
  const n: Node = {
    id: id(), title, body: input.body ?? '', kind: input.kind ?? 'note', props: null, reviewed, rev: 1,
    tags: input.tags ?? [], created_at: now(), updated_at: now(), created_by: USER, updated_by: USER, deleted_at: null,
  };
  nodes.set(n.id, n);
  for (const p of input.projects ?? []) members.add(`${p}|${n.id}`);
  syncWikilinks(n);
  return n;
}

/** For the walkthrough: what the app sees while an AI writes. `mockAiForget`
 * takes it back, so the steps after it find the data they expect. */
(globalThis as { mockAiCapture?: (title: string, near: string) => void }).mockAiCapture = (title, near) => {
  const node = createNode({ title, body: t('Von einer KI.', 'From an AI.'), kind: 'note' }, false);
  node.created_by = 'actor-Claude Code';
  const other = [...nodes.values()].find((n) => n.title === near);
  if (other) addEdge(node.id, other.id);
  notify(
    { type: 'node_upserted', id: node.id },
    { type: 'change_set_committed', id: id(), actor: 'actor-Claude Code', summary: `„${title}“ erstellt` },
  );
};
(globalThis as { mockAiForget?: (title: string) => void }).mockAiForget = (title) => {
  const node = [...nodes.values()].find((n) => n.title === title);
  if (!node) return;
  for (const e of [...edges.values()]) if (e.src === node.id || e.dst === node.id) edges.delete(e.id);
  nodes.delete(node.id);
  notify({ type: 'node_deleted', id: node.id });
};

function createProject(name: string, parent: string | null = null, color: string | null = null): Project {
  const p: Project = { id: id(), parent_id: parent, name, description: '', color, icon: null, sort: projects.size, created_at: now(), created_by: USER, deleted_at: null };
  projects.set(p.id, p);
  return p;
}

function subtree(root: string): Set<string> {
  const out = new Set([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of projects.values()) if (p.parent_id && out.has(p.parent_id) && !out.has(p.id)) (out.add(p.id), (grew = true));
  }
  return out;
}

const projectsOf = (nid: string) => [...projects.values()].filter((p) => !p.deleted_at && members.has(`${p.id}|${nid}`));

function projectList(): ProjectSummary[] {
  const all = [...projects.values()].filter((p) => !p.deleted_at);
  const out: ProjectSummary[] = [];
  const visit = (parent: string | null) => {
    for (const p of all.filter((x) => x.parent_id === parent).sort((a, b) => a.sort - b.sort)) {
      out.push({ project: p, node_count: [...nodes.values()].filter((n) => !n.deleted_at && !isDocument(n.kind) && members.has(`${p.id}|${n.id}`)).length, folder: projectFolders.get(p.id) ?? null });
      visit(p.id);
    }
  };
  visit(null);
  return out;
}

/** `?stress=50000` in a browser: a large invented graph, to profile what it costs to draw. */
const STRESS = import.meta.env.DEV ? Number(new URLSearchParams(location.search).get('stress')) || 0 : 0;
let stressed: GraphSnapshot | null = null;

function stressGraph(): GraphSnapshot {
  if (stressed) {
    return { ...stressed, nodes: stressed.nodes.map((n) => {
      const l = layouts.get(`all|${n.id}`);
      return l ? { ...n, x: l.x, y: l.y } : n;
    }) };
  }
  const groups = [...projects.keys()];
  const stamp = now().toString(16).padStart(12, '0');
  const makeId = (i: number) => `${stamp.slice(0, 8)}-${stamp.slice(8, 12)}-7000-8000-${i.toString(16).padStart(12, '0')}`;
  const batch = 160;
  const nodes = Array.from({ length: STRESS }, (_, i) => ({
    id: makeId(i), title: `Eintrag Nummer ${i}`, kind: 'note', reviewed: true, updated_at: 0, created_by: USER, tags: [],
    projects: [groups[Math.floor(i / batch) % groups.length]], degree: 6, rank: 1 / STRESS, cluster: 0, x: null, y: null, pinned: false,
  }));
  const edges = [];
  for (let i = 0; i < STRESS * 3; i++) {
    const base = Math.floor(Math.random() * Math.floor(STRESS / batch)) * batch;
    const src = base + Math.floor(Math.random() * batch);
    const dst = base + Math.floor(Math.random() * batch);
    if (src !== dst && src < STRESS && dst < STRESS) edges.push({ id: makeId(STRESS + i), src: makeId(src), dst: makeId(dst), relation: 'related_to', origin: 'manual' });
  }
  stressed = { view: 'all', nodes, edges } as unknown as GraphSnapshot;
  return stressed;
}

function graph(project: string | null): GraphSnapshot {
  if (!STRESS) return ownGraph(project);
  // With what is made meanwhile, so that changes to a large graph can be measured.
  const [many, own] = [stressGraph(), ownGraph(null)];
  return { view: 'all', nodes: [...many.nodes, ...own.nodes], edges: [...many.edges, ...own.edges] };
}

function ownGraph(project: string | null): GraphSnapshot {
  const view = project ?? 'all';
  const scope = project ? subtree(project) : null;
  const ns = [...nodes.values()].filter((n) => !n.deleted_at && !isDocument(n.kind) && (!scope || projectsOf(n.id).some((p) => scope.has(p.id))));
  const ids = new Set(ns.map((n) => n.id));
  const es = [...edges.values()].filter((e) => !e.deleted_at && ids.has(e.src) && ids.has(e.dst));
  const degree = new Map<string, number>();
  es.forEach((e) => [e.src, e.dst].forEach((x) => degree.set(x, (degree.get(x) ?? 0) + 1)));
  const measure = analytics(ns.map((n) => n.id), es.map((e) => [e.src, e.dst]));
  return {
    view,
    nodes: ns.map((n) => {
      const l = layouts.get(`${view}|${n.id}`);
      return {
        id: n.id, title: n.title, kind: n.kind, reviewed: n.reviewed, updated_at: n.updated_at, created_by: n.created_by, tags: n.tags,
        projects: projectsOf(n.id).map((p) => p.id), degree: degree.get(n.id) ?? 0, ...measure(n.id), x: l?.x ?? null, y: l?.y ?? null, pinned: l?.pinned ?? false,
      };
    }),
    edges: es.map((e) => ({ id: e.id, src: e.src, dst: e.dst, relation: e.relation, origin: e.origin })),
  };
}

const attachments = new Map<string, { meta: Attachment; bytes: Uint8Array; deleted: boolean }>();

function addAttachment(body: Uint8Array) {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const len = view.getUint32(0, true);
  const input = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + len)));
  const bytes = body.slice(4 + len);
  const meta: Attachment = { id: id(), node_id: input.node, filename: input.filename, mime: input.mime ?? 'application/octet-stream', size: bytes.length, blob_id: textHash(new TextDecoder().decode(bytes)), created_at: now(), created_by: USER };
  attachments.set(meta.id, { meta, bytes, deleted: false });
  record(`„${meta.filename}“ an „${live(input.node).title}“ angehängt`, [input.node]);
  notify({ type: 'node_upserted', id: input.node });
  return meta;
}

function detail(nid: string): NodeDetail {
  const node = live(nid);
  const brief = (x: string) => ({ id: x, title: nodes.get(x)!.title, kind: nodes.get(x)!.kind });
  const active = [...edges.values()].filter((e) => !e.deleted_at && !nodes.get(e.src)!.deleted_at && !nodes.get(e.dst)!.deleted_at);
  return {
    node,
    projects: projectsOf(nid).map((p) => ({ id: p.id, name: p.name })),
    outgoing: active.filter((e) => e.src === nid).map((e) => ({ edge: e, other: brief(e.dst) })),
    incoming: active.filter((e) => e.dst === nid).map((e) => ({ edge: e, other: brief(e.src) })),
    attachments: [...attachments.values()].filter((a) => a.meta.node_id === nid && !a.deleted).map((a) => a.meta),
    file_links: fileLinks.filter((l) => l.node_id === nid),
    read_only: docs.some((d) => d.node === nid && d.source),
    reads: reads.get(nid) ?? null,
    path_issues: pathIssues(node),
  };
}

/** The folder a project's paths refer to: its own, or the nearest parent's. */
function folderOf(pid: string | null): string | null {
  for (let p = pid ? projects.get(pid) : undefined; p; p = p.parent_id ? projects.get(p.parent_id) : undefined) {
    const folder = projectFolders.get(p.id);
    if (folder) return folder;
  }
  return null;
}

/** Paths in inline code, checked against the made-up gone and changed files. */
function pathIssues(n: Node): PathIssue[] {
  if (!projectsOf(n.id).some((p) => folderOf(p.id))) return [];
  const confirmed = (checkedAt.get(n.id) ?? 0) >= n.updated_at;
  const paths = [...new Set([...n.body.matchAll(/`([\w.~-]+(?:\/[\w.-]+)+\.[a-z]+)`/g)].map((m) => m[1]))];
  return paths.flatMap((path): PathIssue[] => {
    if (GONE_FILES.has(path) && !confirmed) return [{ path, missing: true }];
    if (CHANGED_FILES.has(path) && !confirmed) return [{ path, missing: false }];
    return [];
  });
}

function noteRead(nid: string, by: string) {
  const prev = reads.get(nid);
  const again = prev && prev.last_by === by && now() - prev.last_at < 30 * 60_000;
  reads.set(nid, { count: (prev?.count ?? 0) + (again ? 0 : 1), last_at: now(), last_by: by });
}

const brief = (n: Node): NodeBrief => ({ id: n.id, title: n.title, kind: n.kind });

function missingLinks(): MissingLink[] {
  const titles = new Set([...nodes.values()].filter((n) => !n.deleted_at).map((n) => n.title.toLowerCase()));
  const found = new Map<string, MissingLink>();
  for (const n of nodes.values()) {
    if (n.deleted_at) continue;
    const seen = new Set<string>();
    for (const [, raw] of n.body.matchAll(/\[\[([^\]|#]+)/g)) {
      const title = raw.trim();
      const key = title.toLowerCase();
      if (!title || title.includes('{{') || titles.has(key) || seen.has(key)) continue;
      seen.add(key);
      const entry = found.get(key) ?? { title, sources: [] };
      entry.sources.push(brief(n));
      found.set(key, entry);
    }
  }
  return [...found.values()].sort((a, b) => b.sources.length - a.sources.length || a.title.localeCompare(b.title));
}

function projectContext(pid: string): string {
  const p = projects.get(pid)!;
  const scope = subtree(pid);
  const inside = [...nodes.values()].filter((n) => !n.deleted_at && !isDocument(n.kind) && projectsOf(n.id).some((x) => scope.has(x.id)));
  const entries = inside.filter((n) => n.kind !== 'task').map((n) => `### ${n.title} (${n.kind})\n\n${n.body}\n`);
  const tasks = inside.filter((n) => n.kind === 'task').map((n) => `- ${n.title}`);
  return [
    `# ${p.name}\n`,
    `> ${t(`Kontext aus Brainmatter: ${inside.length} Einträge, hier die wichtigsten.`, `Context from Brainmatter: ${inside.length} entries, the most important ones below.`)}\n`,
    p.description ? `${p.description}\n` : '',
    entries.length ? `## ${t('Wichtigste Einträge', 'Most important entries')}\n\n${entries.join('\n')}` : '',
    tasks.length ? `## ${t('Offene Aufgaben', 'Open tasks')}\n\n${tasks.join('\n')}\n` : '',
  ].filter(Boolean).join('\n');
}

// Skills: entries of kind `skill`, their files are attachments named by their path.
type SkillProps = { description: string; source?: SkillSource; on_disk?: boolean; reviewed_version?: SkillVersion };
/** Any stable string hash; the vault uses BLAKE3. */
const textHash = (text: string) => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, '0');
};
interface RepoSkill {
  path: string;
  name: string;
  description: string;
  body: string;
  files: { path: string; text: string }[];
}

const bytes = (text: string) => new TextEncoder().encode(text);
const MIME: Record<string, string> = { py: 'text/x-python', sh: 'text/x-sh', md: 'text/markdown', json: 'application/json', txt: 'text/plain' };
const mimeOf = (path: string) => MIME[path.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';

function addSkillFile(node: string, path: string, text: string) {
  const data = bytes(text);
  const meta: Attachment = { id: id(), node_id: node, filename: path, mime: mimeOf(path), size: data.length, blob_id: textHash(text), created_at: now(), created_by: USER };
  attachments.set(meta.id, { meta, bytes: data, deleted: false });
}

const skillFiles = (node: string) =>
  [...attachments.values()].filter((a) => a.meta.node_id === node && !a.deleted).map((a) => a.meta).sort((a, b) => a.filename.localeCompare(b.filename));

const liveSkills = () => [...nodes.values()].filter((n) => !n.deleted_at && n.kind === 'skill');

function skillInfo(n: Node): SkillInfo {
  const props = (n.props ?? { description: '' }) as SkillProps;
  const files = skillFiles(n.id);
  const hash = textHash([props.description, n.body, ...files.map((f) => f.filename)].join('\0'));
  const last = props.reviewed_version;
  return {
    hash,
    version: last ? last.version + 1 : 1,
    approved: !n.reviewed && last && last.hash !== hash ? last : null,
    pending: false,
    node: { id: n.id, title: n.title, kind: n.kind },
    slug: skillSlug(n.title),
    description: props.description,
    body: n.body,
    files,
    projects: projectsOf(n.id).map((p) => ({ id: p.id, name: p.name })),
    reviewed: n.reviewed,
    source: props.source ?? null,
    on_disk: props.on_disk ?? skillFiles(n.id).length > 0,
    updated_at: n.updated_at,
  };
}

function setSkillProjects(node: string, wanted: string[]) {
  for (const p of projects.keys()) members.delete(`${p}|${node}`);
  for (const p of wanted) members.add(`${p}|${node}`);
}

/** What `github.com/example/agent-skills` holds in the demo. */
const REPO = {
  repo: 'example/agent-skills',
  revision: '9f2c4e1b7a03d5c8e6f1a2b3c4d5e6f7a8b9c0d1',
  skills: [
    {
      path: 'skills/pdf-forms',
      name: 'pdf-forms',
      description: 'Fills in PDF forms: reads the fields, fills them from the data given and checks the result. Use when someone wants a PDF form filled in, or asks which fields a form has.',
      body:
        '# PDF forms\n\n1. List the fields with `python scripts/check_fields.py form.pdf`.\n2. Match the data you were given to those fields. Ask for anything missing; never guess a value.\n' +
        '3. Fill them in with `python scripts/fill_form.py form.pdf values.json out.pdf`.\n4. Run `check_fields.py` on the result and show what went where.\n\nField types and their quirks are in `reference.md`.\n',
      files: [
        { path: 'reference.md', text: '# Field types\n\n- **Text**: plain strings; multi-line fields keep `\\n`.\n- **Checkbox**: the export value, often `Yes` or `On`, not `true`.\n- **Radio**: the value of the chosen option.\n- **Choice**: one of the listed options, spelled exactly.\n\nSigned or flattened forms cannot be filled; say so instead of trying.\n' },
        { path: 'scripts/check_fields.py', text: '"""Lists the fields of a PDF form with their type and current value."""\nimport sys\nfrom pypdf import PdfReader\n\nfor name, field in (PdfReader(sys.argv[1]).get_fields() or {}).items():\n    print(f"{name}\\t{field.get(\'/FT\')}\\t{field.get(\'/V\', \'\')}")\n' },
        { path: 'scripts/fill_form.py', text: '"""Fills a PDF form from a JSON file of field names and values."""\nimport json\nimport sys\nfrom pypdf import PdfReader, PdfWriter\n\nsource, values, target = sys.argv[1:4]\nwriter = PdfWriter(clone_from=PdfReader(source))\nfor page in writer.pages:\n    writer.update_page_form_field_values(page, json.load(open(values)), auto_regenerate=False)\nwriter.write(target)\n' },
      ],
    },
    {
      path: 'skills/commit-messages',
      name: 'commit-messages',
      description: 'Writes a commit message in the Conventional Commits style from the staged changes. Use when someone asks for a commit message or is about to commit.',
      body:
        '# Commit messages\n\nRead the staged diff with `git diff --cached`, then write:\n\n- a subject of at most 50 characters, `type: what changed`, where the type is feat, fix, docs, refactor, test or chore;\n' +
        '- a blank line, then why, if the diff does not say it.\n\nNo full stop at the end. Write “add”, not “added”.\n',
      files: [],
    },
    {
      path: 'skills/webapp-testing',
      name: 'webapp-testing',
      description: 'Checks a local web app in a real browser with Playwright: starts the server, clicks through and takes screenshots. Use when a change to an interface should be seen working, not only tested.',
      body:
        '# Testing a web app\n\nStart the server and the test together:\n\n```sh\npython scripts/with_server.py --port 5173 -- python check.py\n```\n\n' +
        'The helper waits until the server answers and stops it afterwards.\n\n- Wait until the page has settled before reading it.\n- Find elements by role and text, not by CSS classes.\n- Take a screenshot of every state you check, and look at it.\n',
      files: [
        { path: 'scripts/with_server.py', text: '"""Starts a server, waits for its port, runs a command, stops the server."""\nimport socket\nimport subprocess\nimport sys\nimport time\n\nport = int(sys.argv[sys.argv.index("--port") + 1])\ncommand = sys.argv[sys.argv.index("--") + 1:]\nserver = subprocess.Popen(["bun", "run", "dev", "--port", str(port)])\ntry:\n    while socket.socket().connect_ex(("127.0.0.1", port)):\n        time.sleep(0.2)\n    sys.exit(subprocess.call(command))\nfinally:\n    server.terminate()\n' },
      ],
    },
  ] as RepoSkill[],
};

/** Like the vault: an address it cannot read, a repo that is not there, GitHub saying no. */
async function repoAt(url: string): Promise<{ address: SkillAddress; skills: RepoSkill[] }> {
  await new Promise((done) => setTimeout(done, 700));
  const address = parseSkillAddress(String(url ?? ''));
  if (!address) {
    fail('invalid', t(
      'Das ist keine GitHub-Adresse. Es geht ein Repo wie https://github.com/owner/repo, ein Ordner darin, eine SKILL.md oder kurz owner/repo.',
      'That is not a GitHub address. A repo works, like https://github.com/owner/repo, a folder in it, a SKILL.md, or owner/repo for short.',
    ));
  }
  // The demo's way to show what happens when GitHub has had enough.
  if (address.repo.toLowerCase() === 'example/rate-limit') {
    fail('unavailable', t('GitHub nimmt gerade keine Anfragen mehr an. Versuch es in ein paar Minuten noch einmal.', 'GitHub is not taking any more requests right now. Try again in a few minutes.'));
  }
  if (address.repo.toLowerCase() !== REPO.repo) {
    fail('not_found', t(`„${address.repo}“ gibt es auf GitHub nicht, oder es ist nicht öffentlich.`, `“${address.repo}” does not exist on GitHub, or it is not public.`));
  }
  if (address.ref && address.ref !== 'main' && address.ref !== REPO.revision) {
    fail('not_found', t(`In „${REPO.repo}“ gibt es „${address.ref}“ nicht.`, `There is no “${address.ref}” in “${REPO.repo}”.`));
  }
  const skills = REPO.skills.filter((s) => !address.path || s.path === address.path || s.path.startsWith(`${address.path}/`));
  if (!skills.length) fail('not_found', t('Dort liegt kein Skill. Gesucht wird nach Ordnern mit einer SKILL.md.', 'There is no skill there. Brainmatter looks for folders with a SKILL.md in them.'));
  return { address, skills };
}

/** The skill an import would update: imported from the same place before, else the one of that name. */
function existingSkill(s: RepoSkill) {
  const all = liveSkills();
  const from = all.find((n) => {
    const source = (n.props as SkillProps | null)?.source;
    return source?.repo === REPO.repo && source.path === s.path;
  });
  return from ?? all.find((n) => skillSlug(n.title) === skillSlug(s.name)) ?? null;
}

const repoUrl = (address: SkillAddress) =>
  `https://github.com/${REPO.repo}${address.ref || address.path ? `/tree/${address.ref ?? 'main'}${address.path ? `/${address.path}` : ''}` : ''}`;

function importSkill(s: RepoSkill, into: string[]): Node {
  const source: SkillSource = { url: `https://github.com/${REPO.repo}/tree/main/${s.path}`, repo: REPO.repo, path: s.path, revision: REPO.revision, imported_at: now() };
  let n = existingSkill(s);
  const onDisk = n ? ((n.props as SkillProps | null)?.on_disk ?? false) : true;
  if (n) {
    // Updated in place: the files are replaced, the projects stay.
    n.body = s.body;
    n.reviewed = true;
    n.rev++;
    n.updated_at = now();
    for (const a of attachments.values()) if (a.meta.node_id === n.id) a.deleted = true;
  } else {
    n = createNode({ title: s.name, body: s.body, kind: 'skill', projects: into });
  }
  n.props = { description: s.description, source, on_disk: onDisk } satisfies SkillProps;
  for (const f of s.files) addSkillFile(n.id, f.path, f.text);
  return n;
}

function seedSkills(bm: Project, core: Project) {
  const skill = (title: string, description: string, body: string, ps: Project[], files: { path: string; text: string }[] = [], reviewed = true) => {
    const n = createNode({ title, body, kind: 'skill', projects: ps.map((p) => p.id) }, reviewed);
    n.props = { description } satisfies SkillProps;
    for (const f of files) addSkillFile(n.id, f.path, f.text);
    return n;
  };
  skill(
    t('Release-Notizen schreiben', 'Writing release notes'),
    t(
      'Schreibt die Release-Notizen einer neuen Version aus den Commits seit dem letzten Tag. Nutzen, wenn ein Release ansteht oder jemand nach dem Changelog fragt.',
      'Writes the release notes of a new version from the commits since the last tag. Use when a release is due or someone asks for the changelog.',
    ),
    t(
      '## Vorgehen\n\n1. Die Commits seit dem letzten Tag lesen: `git log v1.1.0..HEAD --oneline`.\n2. Nach Neu, Verbessert und Behoben ordnen. Interne Umbauten weglassen.\n3. Jeden Punkt aus Sicht der Nutzer schreiben: was sie jetzt tun können, nicht was im Code geändert wurde.\n4. Deutsch in `CHANGELOG.md`, Englisch in `CHANGELOG.en.md`, beide gleich aufgebaut.\n\nWie das aussieht, zeigt `references/beispiel.md`.\n',
      '## Steps\n\n1. Read the commits since the last tag: `git log v1.1.0..HEAD --oneline`.\n2. Sort them into New, Improved and Fixed. Leave out internal rework.\n3. Write each point from the users’ side: what they can do now, not what changed in the code.\n4. German in `CHANGELOG.md`, English in `CHANGELOG.en.md`, both built the same way.\n\n`references/example.md` shows what it looks like.\n',
    ),
    [bm],
    [{
      path: t('references/beispiel.md', 'references/example.md'),
      text: t('## 1.1.0\n\n### Neu\n\n- **Zeitregler:** Sieh zu, wie dein Graph gewachsen ist.\n\n### Behoben\n\n- Die Suche findet wieder Wörter mit Umlauten.\n', '## 1.1.0\n\n### New\n\n- **Timeline:** Watch your graph grow.\n\n### Fixed\n\n- Search finds words with umlauts again.\n'),
    }],
  );
  // An earlier version of the one in the demo repo, so that importing it again updates it.
  const pdf = skill(
    'pdf-forms',
    'Fills in PDF forms from the data given. Use when someone wants a PDF form filled in.',
    '# PDF forms\n\n1. Match the data you were given to the fields of the form. Ask for anything missing.\n2. Fill them in with `python scripts/fill_form.py form.pdf values.json out.pdf`.\n\nField types are in `reference.md`.\n',
    [],
    REPO.skills[0].files.filter((f) => f.path !== 'scripts/check_fields.py'),
  );
  (pdf.props as SkillProps).source = {
    url: `https://github.com/${REPO.repo}/tree/main/skills/pdf-forms`,
    repo: REPO.repo,
    path: 'skills/pdf-forms',
    revision: 'a41c9e27d0b5f3e8c1a6b2d4e7f9a0c3b5d8e1f2',
    imported_at: now() - 12 * DAY,
  };
  (pdf.props as SkillProps).on_disk = true;
  const written = skill(
    t('Fehler eingrenzen', 'Narrowing down a bug'),
    t(
      'Grenzt einen Fehler Schritt für Schritt ein, bevor etwas geändert wird. Nutzen, wenn ein Test fehlschlägt oder ein Fehler gemeldet wird, dessen Ursache unklar ist.',
      'Narrows a bug down step by step before anything is changed. Use when a test fails or a bug is reported whose cause is unclear.',
    ),
    t(
      '1. Den Fehler zuverlässig auslösen, am besten mit einem Test.\n2. Die Änderung suchen, seit der er auftritt, etwa mit `git bisect`.\n3. Eine Vermutung aufschreiben und prüfen. Nie zwei Dinge auf einmal ändern.\n4. Erst wenn die Ursache feststeht, beheben. Der Test aus Schritt 1 bleibt.\n\nWas du herausgefunden hast, hältst du in Brainmatter fest.\n',
      '1. Make the bug happen reliably, ideally with a test.\n2. Find the change since which it happens, with `git bisect` for instance.\n3. Write down a guess and check it. Never change two things at once.\n4. Fix it only once the cause is clear. The test from step 1 stays.\n\nWrite down what you found out in Brainmatter.\n',
    ),
    [core],
    [],
    false,
  );
  written.created_by = 'actor-Claude Code';
  written.updated_by = 'actor-Claude Code';

  // Reviewed once, then an AI changed it: the app shows what changed since.
  const summary = skill(
    t('Sitzung zusammenfassen', 'Summarising a session'),
    t(
      'Fasst eine Sitzung zusammen und hält Beschlüsse und offene Punkte im Projekt fest. Nutzen, wenn jemand eine Zusammenfassung will.',
      'Summarises a session and saves decisions and open points in the project. Use when someone wants a summary.',
    ),
    t(
      '## Vorgehen\n\n1. Die Sitzung von Anfang bis Ende lesen.\n2. Beschlüsse und offene Punkte sammeln.\n3. Alles in höchstens fünf Zeilen schreiben.\n4. Im Projekt festhalten.\n5. Zahlen und Namen genau übernehmen.\n6. Die Liste der Beschlüsse oben, offene Fragen unten.\n7. Nie Geheimnisse übernehmen.\n',
      '## Steps\n\n1. Read the session from start to end.\n2. Collect decisions and open points.\n3. Write it all in five lines at most.\n4. Save it in the project.\n5. Copy numbers and names exactly.\n6. Decisions on top, open questions below.\n7. Never copy secrets.\n',
    ),
    [core],
    [{ path: 'template.md', text: '# Summary\n' }],
  );
  const oldFile = { ...skillFiles(summary.id)[0], filename: 'notes.md', blob_id: textHash('# Notes\n') };
  summary.props = {
    ...(summary.props as SkillProps),
    on_disk: false,
    reviewed_version: {
      version: 1,
      hash: 'reviewed',
      description: t('Fasst eine Sitzung zusammen. Nutzen, wenn jemand eine Zusammenfassung will.', 'Summarises a session. Use when someone wants a summary.'),
      body: t(
        '## Vorgehen\n\n1. Die Sitzung von Anfang bis Ende lesen.\n2. Beschlüsse und offene Punkte sammeln.\n3. Alles in höchstens zehn Zeilen schreiben.\n4. Im Projekt festhalten.\n5. Zahlen und Namen genau übernehmen.\n6. Die Liste der Beschlüsse oben, offene Fragen unten.\n',
        '## Steps\n\n1. Read the session from start to end.\n2. Collect decisions and open points.\n3. Write it all in ten lines at most.\n4. Save it in the project.\n5. Copy numbers and names exactly.\n6. Decisions on top, open questions below.\n',
      ),
      files: [oldFile, { ...oldFile, id: id(), filename: 'template.md', blob_id: textHash('# Summary, old\n') }],
      saved_at: now() - 3 * DAY,
      saved_by: USER,
      reviewed_at: now() - 3 * DAY,
    },
  } satisfies SkillProps;
  summary.reviewed = false;
  summary.created_by = 'actor-Claude Code';
  summary.updated_by = 'actor-Claude Code';
}

function search(q: Args): SearchHit[] {
  const terms = String(q.text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const scope = q.project ? subtree(q.project) : null;
  return [...nodes.values()]
    .filter((n) => !n.deleted_at && (!scope || projectsOf(n.id).some((p) => scope.has(p.id))) && (!q.kinds?.length || q.kinds.includes(n.kind)))
    .map((n) => {
      const hay = `${n.title} ${n.body}`.toLowerCase();
      const score = terms.reduce((s, t) => s + (n.title.toLowerCase().includes(t) ? 5 : hay.includes(t) ? 1 : -100), 0);
      const t = terms[0];
      const at = t ? n.body.toLowerCase().indexOf(t) : -1;
      const snippet = at >= 0 ? `…${n.body.slice(Math.max(0, at - 30), at)}**${n.body.slice(at, at + t.length)}**${n.body.slice(at + t.length, at + 60)}…` : n.body.slice(0, 100);
      return { node: { id: n.id, title: n.title, kind: n.kind }, snippet, score: terms.length ? score : n.updated_at, semantic: false };
    })
    .filter((h) => !terms.length || h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, q.limit ?? 20);
}

function seed() {
  const bm = createProject('Brainmatter', null, '#7c9cff');
  const core = createProject(T.core, bm.id, '#5fd3a5');
  const ui = createProject('UI', bm.id, '#4cc9f0');
  const life = createProject(T.life, null, '#ffa24c');
  const concept = t('konzept', 'concept');
  const n = (title: string, body: string, ps: Project[], kind = 'note', reviewed = true) =>
    createNode({ title, body, kind, projects: ps.map((p) => p.id), tags: kind === 'concept' ? [concept] : [] }, reviewed);
  n('Brainmatter', t('Lokaler Wissensgraph mit [[MCP]]-Hub. Kern in Rust: [[SQLCipher]], [[Tokio]]. UI mit [[Svelte 5]] und [[Sigma.js]].', 'Local knowledge graph with an [[MCP]] hub. Core in Rust: [[SQLCipher]], [[Tokio]]. UI with [[Svelte 5]] and [[Sigma.js]].'), [bm], 'concept');
  n('SQLCipher', t('Verschlüsselt jede Seite der SQLite-Datenbank mit AES-256. Auf macOS über **CommonCrypto**.', 'Encrypts every page of the SQLite database with AES-256. On macOS through **CommonCrypto**.'), [core], 'concept');
  n('Argon2id', t('Speicherintensive Passwort-KDF. Wir nutzen 128 MiB, t=3, p=4 (~0,5 s).', 'Memory-hard password KDF. We use 128 MiB, t=3, p=4 (~0.5 s).'), [core], 'concept');
  n(T.vault, t('Der DEK wird pro Slot gewrappt: Passwort ([[Argon2id]]), Recovery-Key, [[Touch ID]].', 'The DEK is wrapped once per slot: password ([[Argon2id]]), recovery key, [[Touch ID]].'), [core]);
  n('Touch ID', t('LocalAuthentication + Keychain ohne UI. Nach Updates einmal Passwort.', 'LocalAuthentication + Keychain without UI. After an update, the password once.'), [core]);
  n('Tokio', t('Asynchrone Laufzeit für Rust mit Work-Stealing-Scheduler.', 'Async runtime for Rust with a work-stealing scheduler.'), [core], 'concept');
  n('MCP', t('Model Context Protocol: KIs rufen Tools von Servern auf. Wir nutzen rmcp über Streamable HTTP.', 'Model Context Protocol: AIs call tools on servers. We use rmcp over Streamable HTTP.'), [bm], 'concept');
  n('Svelte 5', 'Runes: `$state`, `$derived`, `$effect`.', [ui], 'concept');
  n('Sigma.js', t('WebGL-Graph-Rendering, 50k Knoten bei 60 fps in WKWebView.', 'WebGL graph rendering, 50k nodes at 60 fps in WKWebView.'), [ui], 'source');
  n(T.palette, t('⌘K öffnet Suche und Aktionen. Verlinkt [[Svelte 5]].', '⌘K opens search and actions. Links to [[Svelte 5]].'), [ui], 'task');
  n(T.layout, t('ForceAtlas2 im Worker, Positionen pro Ansicht gespeichert. Siehe [[Sigma.js]].', 'ForceAtlas2 in a worker, positions saved per view. See [[Sigma.js]].'), [ui]);
  n(T.hybrid, t('BM25 + Vektoren mit RRF. Kommt in Phase 4. Ergänzt [[SQLCipher]] FTS5.', 'BM25 + vectors with RRF. Comes in phase 4. Adds to [[SQLCipher]] FTS5.'), [core], 'decision', false);
  n(T.sourdough, t('Anstellgut 1:5:5 füttern, 12 h Gare bei 24 °C.', 'Feed the starter 1:5:5, 12 h proof at 24 °C.'), [life]);
  n(T.starter, t('Anstellgut im Verhältnis 1:5:5 füttern und 12 Stunden bei 24 Grad gehen lassen.', 'Feed the starter at 1:5:5 and let it rise for 12 hours at 24 degrees.'), [life]);
  n(T.rye, t('Basiert auf [[Sauerteig]]. 70 % Roggen, 30 % Dinkel.', 'Based on [[Sourdough]]. 70 % rye, 30 % spelt.'), [life]);
  n(T.marathon, t('16 Wochen, lange Läufe sonntags, Intervalle dienstags.', '16 weeks, long runs on Sundays, intervals on Tuesdays.'), [life], 'task');
  n(t('Code-Review', 'Code review'), t('Prüfe {{datei}} auf {{thema}}. Nenne nur Fehler, keine Stilfragen.', 'Check {{file}} for {{topic}}. Name only bugs, no matters of style.'), [], 'template');
  n(t('Übergabe', 'Handover'), t('Fasse den Stand von {{projekt}} für die nächste Sitzung zusammen.', 'Sum up where {{project}} stands, for the next session.'), [bm], 'template', false);
  const ids = [...nodes.values()];
  const guide = addDoc(
    bm.id,
    t('Handbuch', 'Handbook'),
    t(
      '# Überblick\n\nBrainmatter hält dein Wissen lokal und verschlüsselt. Diese Seite erklärt, wie die Teile zusammenspielen.\n\n## Der Tresor\n\nAlles liegt in einem Tresor, den dein Passwort oder Touch ID öffnet. Ohne eines von beiden kommt niemand an die Daten, auch keine KI.\n\n## Verbindungen\n\nEinträge verbinden sich über Links im Text oder über benannte Beziehungen.\n\n```sh\nbun run tauri dev\n```\n\n## KI-Zugriff\n\nJede KI bekommt ihr eigenes Token und sieht nur, was du erlaubst.',
      '# Overview\n\nBrainmatter keeps your knowledge local and encrypted. This page explains how the parts fit together.\n\n## The vault\n\nEverything sits in a vault that your password or Touch ID opens. Without one of them, nobody gets at the data, no AI either.\n\n## Links\n\nEntries connect through links in the text or through named relations.\n\n```sh\nbun run tauri dev\n```\n\n## AI access\n\nEach AI gets its own token and sees only what you allow.',
    ),
  );
  addDoc(bm.id, 'Installation', t('# Installation\n\nZiehe die App in den Programme-Ordner und starte sie.', '# Installation\n\nDrag the app into Applications and open it.'), guide.id);
  const architecture = addDoc(bm.id, t('Architektur', 'Architecture'), t('# Architektur\n\nDer Kern ist in Rust geschrieben.', '# Architecture\n\nThe core is written in Rust.'));
  const handbook = t('handbuch', 'handbook');
  guide.tags = [handbook, 'start'];
  architecture.tags = [handbook];
  addEdge(ids[3].id, ids[1].id, 'depends_on');
  addEdge(ids[6].id, ids[5].id, 'depends_on', 'ai');
  const H = 3_600_000;
  const byTitle = (t: string) => ids.find((x) => x.title === t)!.id;

  // Upkeep: a folder for the app's project, an entry with a gone and a changed
  // file and a link to nothing, reads, and old notes nobody opened since.
  projectFolders.set(bm.id, '/Users/alex/brainmatter');
  n(
    t('Sperren', 'Locking'),
    t(
      'Die Sperre steht in `app/src-tauri/src/session.rs`, früher in `app/src-tauri/src/lock.rs`. Den Schlüssel hält der [[Schlüsselbund]].',
      'Locking lives in `app/src-tauri/src/session.rs`, formerly in `app/src-tauri/src/lock.rs`. The [[Keychain]] holds the key.',
    ),
    [core],
  );
  readsSince = now() - 120 * DAY;
  reads.set(byTitle('SQLCipher'), { count: 14, last_at: now() - 26 * H, last_by: 'Claude Code' });
  reads.set(byTitle('Touch ID'), { count: 3, last_at: now() - 3 * DAY, last_by: userName });
  const trip = n(t('Reise nach Lissabon', 'Trip to Lisbon'), t('Unterkunft in der Alfama, drei Nächte.', 'A place in Alfama, three nights.'), [life]);
  for (const old of [trip, nodes.get(byTitle(T.rye))!]) old.created_at = old.updated_at = now() - 140 * DAY;
  clients.push({ id: id(), name: t('Test-Agent', 'Test agent'), scopes: ['read'], projects: [], created_at: now() - DAY, last_seen_at: now() - 2 * H, expires_at: now() + 6 * DAY });
  clients.push({ id: id(), name: 'Claude Code', scopes: ['read', 'write'], projects: [], created_at: now() - 72 * H, last_seen_at: now() - 6 * 60_000 });
  clients.push({ id: id(), name: 'Cursor', scopes: ['read'], projects: [core.id], created_at: now() - 50 * H, last_seen_at: null });
  // Summaries are stored German, as the core writes them; the interface translates them.
  record(t('Demo-Daten angelegt', 'Created the demo data'), [], { ago: 72 * H });
  record(`„${T.marathon}“ erstellt`, [byTitle(T.marathon)], { ago: 50 * H });
  record('5 Einträge, 4 Verbindungen erfasst', ['Brainmatter', 'SQLCipher', 'Argon2id', T.vault, 'Touch ID'].map(byTitle),
    { actor: 'Claude Code', client: 'claude-code', ago: 27 * H });
  record(`„${T.rye}“ bearbeitet`, [byTitle(T.rye)], { ago: 26 * H, reverted: true });
  record(`Projekt „${T.life}“ erstellt`, [], { ago: 5 * H });
  record(`„${T.hybrid}“ erstellt`, [byTitle(T.hybrid)], { actor: 'Cursor', client: 'cursor', ago: 3 * H });
  record(`„${T.sourdough}“ gelöscht`, [byTitle(T.sourdough)], { actor: 'Codex', client: 'codex', ago: 2 * H, reverted: true });
  record('Verbindung erstellt', [], { actor: 'Claude Code', client: 'claude-code', ago: 40 * 60_000 });
  record(`„${T.vault}“ bearbeitet`, [byTitle(T.vault)], { actor: 'Claude Code', client: 'claude-code', ago: 6 * 60_000 });
  seedSkills(bm, core);
}

const MEMORY_RULE =
  '## Brainmatter\n\nBrainmatter (MCP server `brainmatter`) is my knowledge graph and your long-term memory, shared with my other AI tools and sessions.\n' +
  '- Before you start a task, look up what is already known: `project_overview` for the project, `search` for the topic.\n' +
  '- If a task matches one of my skills (`list_skills`), load it with `get_skill` and follow it.\n';
const MEMORY_RULE_WRITE =
  '- Save unasked what a later session will need, as soon as it comes up: decisions with their reasons, findings, conventions, my corrections, open tasks. Use `capture`, and `update` an existing entry rather than adding a near-duplicate.\n' +
  '- No secrets, and nothing that code or git already records.\n';
const TARGET_NAMES: Record<string, string> = { claude_code: 'Claude Code', claude_desktop: 'Claude Desktop', cursor: 'Cursor', codex: 'Codex', antigravity: 'Antigravity' };
const RULE_FILES: Record<string, string> = { claude_code: '~/.claude/CLAUDE.md', cursor: '~/.cursor/rules/brainmatter.mdc', codex: '~/.codex/AGENTS.md', antigravity: '~/.gemini/config/rules/brainmatter.md' };
const SKILL_DIRS: Record<string, string> = { claude_code: '~/.claude/skills', cursor: '~/.cursor/skills', codex: '~/.agents/skills', antigravity: '~/.gemini/config/skills' };
/** Clients whose own instructions hold the memory rule. */
const rules = new Set<string>();
/** Clients whose skill folder holds Brainmatter's commands and skills. */
const skillMenus = new Set<string>();

/** What a client finds in its skill folder: its commands, and reviewed templates and skills in its projects. */
function skillMenu(client: AiClient): number {
  if (!client.scopes.includes('read')) return 0;
  const inScope = (n: Node) => {
    const of = projectsOf(n.id).map((p) => p.id);
    return !client.projects.length || !of.length || of.some((p) => client.projects.includes(p));
  };
  const names = new Set(client.scopes.includes('write') ? ['setup-project', 'update-docs', 'capture-session', 'recall', 'tidy-project'] : ['recall']);
  for (const n of nodes.values()) {
    if (n.deleted_at || !n.reviewed || !inScope(n)) continue;
    if (n.kind === 'template') names.add(n.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    if (n.kind === 'skill') names.add(`skill-${skillSlug(n.title)}`);
  }
  return names.size;
}

/** Where each client finds its menu. Cursor also reads the folders of Claude Code and Codex, so it writes none of its own then. */
function skillMenuStatus(target: string): { skills_dir: string | null; skill_menu: boolean; skills: number } {
  const own = SKILL_DIRS[target] ?? null;
  const client = (t: string) => (skillMenus.has(t) ? clients.find((c) => c.name === TARGET_NAMES[t]) : undefined);
  if (!own || !client(target)) return { skills_dir: own, skill_menu: false, skills: 0 };
  const from = target === 'cursor' ? (['claude_code', 'codex'].find((t) => client(t)) ?? target) : target;
  return { skills_dir: SKILL_DIRS[from], skill_menu: true, skills: skillMenu(client(from)!) };
}

const handlers: Record<string, (a: Args) => unknown> = {
  mcp_info: () => ({
    url: 'http://127.0.0.1:47474/mcp',
    running: true,
    error: null,
    bridge_path: '/Applications/Brainmatter.app/Contents/MacOS/brainmatter-mcp',
    bridge_exists: true,
    clients,
    rule: MEMORY_RULE + MEMORY_RULE_WRITE,
    rule_read_only: MEMORY_RULE,
  }),
  create_client: (a) => {
    if (!String(a.name).trim()) fail('invalid', t('Bitte einen Namen angeben.', 'Please enter a name.'));
    if (clients.some((c) => c.name.toLowerCase() === a.name.trim().toLowerCase())) fail('invalid', t(`Es gibt schon eine Verbindung namens „${a.name}“.`, `There is already a connection named “${a.name}”.`));
    const expires_at = a.expiresInDays ? now() + a.expiresInDays * DAY : null;
    const client: AiClient = { id: id(), name: a.name.trim(), scopes: a.scopes, projects: a.projects, created_at: now(), last_seen_at: null, expires_at };
    clients.push(client);
    return { client, token: 'bm_mock_Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg' };
  },
  revoke_client: (a) => {
    const [gone] = clients.splice(clients.findIndex((c) => c.id === a.id), 1);
    const target = Object.entries(TARGET_NAMES).find(([, n]) => n === gone?.name)?.[0];
    if (target) rules.delete(target);
    if (target) skillMenus.delete(target);
  },
  integrations: () =>
    ([['claude_code', 'Claude Code', true], ['claude_desktop', 'Claude Desktop', true], ['cursor', 'Cursor', true], ['codex', 'Codex', false], ['antigravity', 'Antigravity', false]] as const).map(
      ([target, name, installed]) => ({
        target,
        name,
        installed,
        configured: clients.some((c) => c.name === name),
        available: installed,
        unavailable_reason: installed ? null : `${name} ist auf diesem Mac nicht installiert.`,
        rule_file: RULE_FILES[target] ?? null,
        rule: rules.has(target),
        ...skillMenuStatus(target),
      }),
    ),
  set_memory_rule: (a) => void (a.on ? rules.add(a.target) : rules.delete(a.target)),
  set_skill_menu: (a) => void (a.on && SKILL_DIRS[a.target] ? skillMenus.add(a.target) : skillMenus.delete(a.target)),
  connect_integration: (a) => {
    const name = TARGET_NAMES[a.target];
    const old = clients.findIndex((c) => c.name === name);
    if (old >= 0) clients.splice(old, 1);
    const client: AiClient = { id: id(), name, scopes: a.scopes, projects: a.projects, created_at: now(), last_seen_at: null };
    clients.push(client);
    if (a.memory && RULE_FILES[a.target]) rules.add(a.target);
    else rules.delete(a.target);
    if (a.skillMenu && SKILL_DIRS[a.target]) skillMenus.add(a.target);
    else skillMenus.delete(a.target);
    return client;
  },
  session_status: () => status(),
  create_vault: (a) => {
    if (String(a.password).length < 8) fail('invalid', t('Das Passwort braucht mindestens 8 Zeichen.', 'The password needs at least 8 characters.'));
    userName = a.name;
    state = 'unlocked';
    emit('bm:session', status());
    return '7K3Q-M9XA-2PZD-W4TB-8HNR-C6FE-1VJS-QY5G-0KAM';
  },
  unlock_password: (a) => {
    if (a.password !== 'demo1234') fail('wrong_password', t('Falsches Passwort. (Mock: demo1234)', 'Wrong password. (Mock: demo1234)'));
    state = 'unlocked';
    emit('bm:session', status());
  },
  unlock_recovery: () => ((state = 'unlocked'), emit('bm:session', status())),
  // Behaves as if the user dismissed the prompt, unless `?touchid=ok`.
  unlock_touch_id: () => {
    if (new URLSearchParams(location.search).get('touchid') !== 'ok') fail('touch_id_cancelled', t('Touch ID abgebrochen.', 'Touch ID cancelled.'));
    state = 'unlocked';
    emit('bm:session', status());
  },
  enroll_touch_id: () => void (touchId = true),
  disable_touch_id: () => void (touchId = false),
  change_password: (a) => {
    if (a.current !== 'demo1234') fail('wrong_password', t('Falsches Passwort.', 'Wrong password.'));
  },
  rotate_recovery_key: (a) => {
    if (a.current !== 'demo1234') fail('wrong_password', t('Falsches Passwort.', 'Wrong password.'));
    return 'N3W4-K3Y5-ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345';
  },
  lock: () => ((state = 'locked'), emit('bm:session', status())),
  get_settings: () => settings,
  update_settings: (a) => (settings = { ...a.settings, backup_copy: settings.backup_copy, auto_lock_minutes: Math.max(1, a.settings.auto_lock_minutes) }),
  touch: () => undefined,

  projects: () => projectList(),
  create_project: (a) => {
    const p = createProject(a.input.name, a.input.parent ?? null);
    record(`Projekt „${p.name}“ erstellt`);
    notify({ type: 'project_upserted', id: p.id });
    return p;
  },
  add_to_project: (a) => {
    a.nodes.forEach((n: string) => members.add(`${a.project}|${n}`));
    notify({ type: 'membership_changed', project: a.project, node: a.nodes[0], member: true });
    return a.nodes.length;
  },
  remove_from_project: (a) => {
    a.nodes.forEach((n: string) => members.delete(`${a.project}|${n}`));
    notify({ type: 'membership_changed', project: a.project, node: a.nodes[0], member: false });
    return a.nodes.length;
  },
  graph: (a) => graph(a.project ?? null),
  graph_part: (a) => {
    const whole = graph(a.project ?? null);
    const ids = new Set<string>(a.ids);
    const nodes = whole.nodes.filter((n) => ids.has(n.id)).map((n) => ({ ...n, rank: 0, cluster: 0 }));
    const shown = new Set(nodes.map((n) => n.id));
    return { view: whole.view, nodes, edges: whole.edges.filter((e) => shown.has(e.src) || shown.has(e.dst)) };
  },
  save_layout: (a) => {
    for (const p of a.positions) layouts.set(`${a.view}|${p.node}`, p);
  },
  node_detail: (a) => {
    const d = detail(a.id);
    noteRead(a.id, userName);
    return d;
  },
  search: (a) => search(a.query),
  favorites: () =>
    [...favorites]
      .map((fid) => nodes.get(fid))
      .filter((n): n is Node => !!n && !n.deleted_at)
      .map((n) => ({ id: n.id, title: n.title, kind: n.kind })),
  set_favorite: (a) => void (a.favorite ? favorites.add(a.id) : favorites.delete(a.id)),
  tag_counts: () => {
    const counts = new Map<string, number>();
    for (const n of nodes.values()) {
      if (!n.deleted_at && !isDocument(n.kind)) n.tags.forEach((t) => counts.set(t, (counts.get(t) ?? 0) + 1));
    }
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((x, y) => y.count - x.count);
  },
  actors: () => [
    { id: USER, kind: 'user', name: userName, color: null, created_at: 0 },
    { id: 'actor-Claude Code', kind: 'ai', name: 'Claude Code', color: null, created_at: 0 },
  ],
  rename_project: (a) => {
    const p = projects.get(a.id);
    if (!p) fail('not_found', t('Projekt nicht gefunden', 'Project not found'));
    record(`Projekt „${p.name}“ in „${a.name}“ umbenannt`);
    p.name = a.name;
    notify({ type: 'project_upserted', id: p.id });
    return p;
  },
  move_project: (a) => {
    const p = projects.get(a.id);
    if (!p) fail('not_found', t('Projekt nicht gefunden', 'Project not found'));
    if (a.parent && subtree(a.id).has(a.parent)) fail('invalid', 'a project cannot go inside itself');
    p.parent_id = a.parent ?? null;
    const siblings = [...projects.values()]
      .filter((o) => !o.deleted_at && o.parent_id === p.parent_id && o.id !== p.id)
      .sort((x, y) => x.sort - y.sort);
    siblings.splice(Math.min(a.position, siblings.length), 0, p);
    siblings.forEach((o, i) => (o.sort = i));
    record(`Projekt „${p.name}“ verschoben`);
    notify({ type: 'project_upserted', id: p.id });
  },
  project_delete_preview: (a) => {
    const tree = subtree(a.id);
    const inTree = [...nodes.values()].filter((n) => !n.deleted_at && projectsOf(n.id).some((p) => tree.has(p.id)));
    const only = (n: Node) => projectsOf(n.id).every((p) => tree.has(p.id));
    return {
      subprojects: tree.size - 1,
      entries_only_here: inTree.filter((n) => !isDocument(n.kind) && only(n)).length,
      entries_elsewhere: inTree.filter((n) => !isDocument(n.kind) && !only(n)).length,
      documents: inTree.filter((n) => isDocument(n.kind) && only(n)).length,
    };
  },
  delete_project: (a) => {
    const tree = subtree(a.id);
    let trashed = 0;
    for (const n of nodes.values()) {
      const own = projectsOf(n.id);
      const only = !n.deleted_at && own.length > 0 && own.every((p) => tree.has(p.id));
      if (only && (a.withEntries || isDocument(n.kind))) {
        n.deleted_at = now();
        trashed++;
      }
    }
    for (const id of tree) projects.get(id)!.deleted_at = now();
    record(`Projekt „${projects.get(a.id)!.name}“ gelöscht`);
    notify({ type: 'project_deleted', id: a.id });
    return trashed;
  },
  doc_tree: (a) => docTree(a.project),
  create_doc_page: (a) => {
    const node = addDoc(a.project, a.title, '', a.parent ?? null);
    notify({ type: 'node_upserted', id: node.id });
    return node;
  },
  place_doc_page: (a) => {
    const doc = docs.find((d) => d.node === a.id);
    if (!doc) fail('not_found', t('Seite nicht gefunden', 'Page not found'));
    if (doc.source) fail('conflict', 'this page mirrors a file and can only be changed there');
    doc.parent = a.parent ?? null;
    const siblings = docs.filter((d) => d.project === doc.project && d.parent === doc.parent && d !== doc).sort((x, y) => x.sort - y.sort);
    siblings.splice(a.position, 0, doc);
    siblings.forEach((d, i) => (d.sort = i));
    notify({ type: 'node_upserted', id: doc.node });
  },
  doc_sources: (a) =>
    docSources
      .filter((s) => s.project_id === a.project)
      .map((s) => ({ ...s, pages: docs.filter((d) => d.source === s.id && !nodes.get(d.node)?.deleted_at).length })),
  add_doc_source: (a) => {
    const source = { id: id(), project_id: a.project, path: a.folder ? '/Users/alex/Projekte/app/docs' : '/Users/alex/Projekte/app/README.md', created_at: now() };
    docSources.push(source);
    addDoc(a.project, 'Einrichtung', '# Einrichtung\n\nAus der Datei im Repo.', null, source.id, 'einrichtung.md');
    return { added: 1, updated: 0, removed: 0, unchanged: 0, skipped: 0 };
  },
  sync_doc_sources: () => ({ changed: 0, skipped: 0, unreachable: [] }),
  remove_doc_source: (a) => {
    docSources.splice(docSources.findIndex((s) => s.id === a.id), 1);
    for (const d of docs) {
      const n = nodes.get(d.node);
      if (d.source === a.id && n) n.deleted_at = now();
    }
  },
  // Copies, like every answer of the real backend.
  file_links: (a) => fileLinks.filter((l) => l.node_id === a.node).map((l) => ({ ...l })),
  link_files: (a) => {
    fileLinks.push({ id: id(), node_id: a.node, path: a.folders ? '/Users/alex/Projekte/docs' : '/Users/alex/Projekte/Spezifikation.md', label: a.folders ? 'docs' : 'Spezifikation.md', approved_for_ai: true, exists: true, is_dir: a.folders });
    fileLinks.push({ id: id(), node_id: a.node, path: '/Users/alex/.ssh/config', label: 'config', approved_for_ai: false, exists: true, is_dir: false });
    fileLinks.push({ id: id(), node_id: a.node, path: '/Users/alex/Alt/Entwurf.md', label: 'Entwurf.md', approved_for_ai: true, exists: false, is_dir: false });
    return 1;
  },
  set_file_link_approved: (a) => {
    const link = fileLinks.find((l) => l.id === a.id);
    if (link) link.approved_for_ai = a.approved;
  },
  delete_file_link: (a) => void fileLinks.splice(fileLinks.findIndex((l) => l.id === a.id), 1),
  reveal_file: () => undefined,
  open_file: () => undefined,
  templates: () =>
    [...nodes.values()]
      .filter((n) => !n.deleted_at && n.kind === 'template')
      .sort((a, b) => a.title.localeCompare(b.title))
      .map((n) => ({
        node: { id: n.id, title: n.title, kind: n.kind },
        slug: n.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        body: n.body,
        arguments: [...new Set([...n.body.matchAll(/\{\{\s*([\p{L}\p{N}_-]+)\s*\}\}/gu)].map((m) => m[1]))],
        projects: projectsOf(n.id).map((p) => ({ id: p.id, name: p.name })),
        reviewed: n.reviewed,
      })),
  skills: () => liveSkills().sort((a, b) => a.title.localeCompare(b.title)).map(skillInfo),
  save_skill: (a) => {
    const input = a.input;
    const title = String(input.title ?? '').trim();
    const description = String(input.description ?? '').trim();
    if (!title) fail('invalid', t('Der Skill braucht einen Namen.', 'The skill needs a name.'));
    if (!description) fail('invalid', t('Der Skill braucht eine Beschreibung. Nach ihr wählt eine KI ihn aus.', 'The skill needs a description. That is what an AI picks it by.'));
    const slug = skillSlug(title);
    if (!slug) fail('invalid', t('Der Name braucht mindestens einen Buchstaben oder eine Ziffer.', 'The name needs at least one letter or digit.'));
    const clash = liveSkills().find((n) => n.id !== input.id && skillSlug(n.title) === slug);
    if (clash) fail('conflict', t(`Es gibt schon einen Skill namens „${clash.title}“.`, `There is already a skill called “${clash.title}”.`));
    let n: Node;
    if (input.id) {
      n = live(input.id);
      if (n.kind !== 'skill') fail('invalid', t('Dieser Eintrag ist kein Skill.', 'This entry is not a skill.'));
      n.title = title;
      n.body = input.body ?? '';
      n.rev++;
      n.updated_at = now();
      syncWikilinks(n);
    } else {
      n = createNode({ title, body: input.body ?? '', kind: 'skill' });
    }
    n.props = { ...(n.props as SkillProps | null), description } satisfies SkillProps;
    setSkillProjects(n.id, input.projects ?? []);
    record(`„${n.title}“ ${input.id ? 'bearbeitet' : 'erstellt'}`, [n.id]);
    notify({ type: 'node_upserted', id: n.id });
    return skillInfo(n);
  },
  set_skill_on_disk: (a) => {
    const n = live(a.id);
    if (n.kind !== 'skill') fail('invalid', t('Dieser Eintrag ist kein Skill.', 'This entry is not a skill.'));
    n.props = { ...(n.props as SkillProps), on_disk: !!a.on } satisfies SkillProps;
    n.rev++;
    record(`Skill „${n.title}“ ${a.on ? 'als Dateien' : 'über Brainmatter'} bereitgestellt`, [n.id]);
    notify({ type: 'node_upserted', id: n.id });
    return skillInfo(n);
  },
  preview_skill_import: async (a) => {
    const { address, skills } = await repoAt(a.url);
    return {
      url: repoUrl(address),
      repo: REPO.repo,
      revision: REPO.revision,
      skills: skills.map((s) => ({
        path: s.path,
        name: s.name,
        description: s.description,
        body: s.body,
        files: s.files.map((f) => ({ path: f.path, size: bytes(f.text).length })),
        size: bytes(s.body).length + s.files.reduce((sum, f) => sum + bytes(f.text).length, 0),
        existing: existingSkill(s)?.id ?? null,
      })),
    };
  },
  import_skills: async (a) => {
    const { skills } = await repoAt(a.url);
    if (a.revision !== REPO.revision) fail('conflict', t('Das Repo hat sich seit der Vorschau geändert. Lade sie bitte noch einmal.', 'The repo has changed since the preview. Please load it again.'));
    const chosen = skills.filter((s) => (a.paths as string[]).includes(s.path));
    if (!chosen.length) fail('invalid', t('Kein Skill ausgewählt.', 'No skill chosen.'));
    const made = chosen.map((s) => importSkill(s, a.projects ?? []));
    record(`„${REPO.repo}“ importiert`, made.map((n) => n.id));
    notify(...made.map((n) => ({ type: 'node_upserted' as const, id: n.id })));
    return made.map(skillInfo);
  },
  trash: () =>
    [...nodes.values()]
      .filter((n) => n.deleted_at)
      .sort((a, b) => b.deleted_at! - a.deleted_at!)
      .map((n) => ({ node: { id: n.id, title: n.title, kind: n.kind }, deleted_at: n.deleted_at! })),
  restore_node: (a) => {
    const n = nodes.get(a.id);
    if (!n?.deleted_at) fail('invalid', 'this entry is not in the trash');
    for (const e of edges.values()) if (e.deleted_at === n.deleted_at && (e.src === n.id || e.dst === n.id)) e.deleted_at = null;
    n.deleted_at = null;
    record(`„${n.title}“ wiederhergestellt`, [n.id]);
    notify({ type: 'node_upserted', id: n.id });
    return n;
  },
  purge_node: (a) => {
    const n = nodes.get(a.id);
    if (!n?.deleted_at) fail('invalid', 'only entries in the trash can be erased');
    for (const [key, e] of edges) if (e.src === n.id || e.dst === n.id) edges.delete(key);
    nodes.delete(n.id);
    notify({ type: 'node_deleted', id: n.id });
  },
  app_version: () => '1.6.1',
  // Only when asked, so screenshots do not all show an update.
  check_update: () => (updateChecks++ > 0 ? { version: '0.5.0', notes: '### Neu\n- **Etwas Schönes:** Ein Beispiel für Update-Notizen.' } : null),
  install_update: () => undefined,
  hide_capture: () => undefined,
  show_main_window: () => undefined,
  hide_tray: () => undefined,
  open_in_main: () => undefined,
  toggle_capture: () => undefined,
  dismiss_unlock_request: () => undefined,
  hide_unlock_prompt: () => undefined,
  backup_status: () => backupStatus(),
  backup_now: () => {
    const b = { name: `backup-${now()}.db`, at: now(), size: 2_450_000 };
    backups.unshift(b);
    if (settings.backup_copy) copiedAt = b.at;
    return b;
  },
  choose_backup_copy: () => {
    settings = { ...settings, backup_copy: '/Volumes/Archiv' };
    copiedAt = backups[0]?.at ?? null;
    return backupStatus();
  },
  remove_backup_copy: () => {
    settings = { ...settings, backup_copy: null };
    return backupStatus();
  },
  adopt_backup: (a) => {
    if (a.password !== 'demo1234') fail('wrong_password', t('Falsches Passwort.', 'Wrong password.'));
    settings = { ...settings, backup_copy: '/Volumes/Archiv' };
    state = 'unlocked';
    emit('bm:session', status());
    return true;
  },
  export_markdown: (a) => {
    if (a.password !== 'demo1234') fail('wrong_password', t('Falsches Passwort.', 'Wrong password.'));
    return { folder: '/Users/alex/Dokumente/Brainmatter-Export-2026-11-01', entries: 16, attachments: 2, failed_attachments: [] };
  },
  import_preview: () => importSummary(null),
  import_markdown: () => {
    const top = createProject('Obsidian');
    const reading = createProject('Lesen', top.id);
    const made = [
      createNode({ title: 'Atomare Notizen', body: 'Klein genug, um sie zu verlinken.', tags: ['methode'], projects: [top.id] }),
      createNode({ title: 'Zettelkasten', body: 'Eine Idee pro Zettel, verbunden mit [[Atomare Notizen]].', kind: 'concept', tags: ['methode'], projects: [top.id] }),
      createNode({ title: 'Wie man Bücher liest', body: 'Notizen beim Lesen, siehe [[Zettelkasten]].', kind: 'source', projects: [reading.id] }),
    ];
    record('„Obsidian“ importiert', made.map((n) => n.id));
    imported.set(changeSets[0].id, [top.id, reading.id]);
    notify(
      ...[top, reading].map((p) => ({ type: 'project_upserted' as const, id: p.id })),
      ...made.map((n) => ({ type: 'node_upserted' as const, id: n.id })),
    );
    return importSummary(changeSets[0].id);
  },
  restore_backup: (a) => {
    if (a.password !== 'demo1234') fail('wrong_password', t('Falsches Passwort.', 'Wrong password.'));
    state = 'locked';
    emit('bm:session', status());
  },
  add_attachment: (a) => addAttachment(a as unknown as Uint8Array),
  attachment_data: (a) => {
    const found = attachments.get(a.id);
    if (!found || found.deleted) fail('not_found', t('Anhang nicht gefunden', 'Attachment not found'));
    return found.bytes.buffer.slice(found.bytes.byteOffset, found.bytes.byteOffset + found.bytes.byteLength);
  },
  delete_attachment: (a) => {
    const found = attachments.get(a.id);
    if (!found) fail('not_found', t('Anhang nicht gefunden', 'Attachment not found'));
    found.deleted = true;
    record(`Anhang „${found.meta.filename}“ entfernt`);
    notify({ type: 'node_upserted', id: found.meta.node_id });
  },
  export_attachment: () => true,
  model_status: () => modelStatus(),
  download_model: () => downloadModel(),
  remove_model: () => {
    modelState = 'missing';
    modelBytes = 0;
    emit('bm:model', modelStatus());
  },
  link_suggestions: (a) => (modelState === 'ready' ? linkSuggestions(a.id) : []),
  dismiss_suggestion: (a) => void dismissed.add(`${a.a}|${a.b}`),
  accept_suggestion: (a) => {
    const e = addEdge(a.src, a.dst, 'related_to', 'suggestion');
    notify({ type: 'edge_upserted', id: e.id, src: e.src, dst: e.dst });
    return e;
  },
  merge_nodes: (a) => {
    const keep = live(a.keep);
    for (const other of a.others as string[]) {
      const o = live(other);
      keep.body = `${keep.body}\n\n${o.body}`.trim();
      o.deleted_at = now();
      for (const e of edges.values()) if (e.src === other || e.dst === other) e.deleted_at ??= now();
      notify({ type: 'node_deleted', id: other });
    }
    record(`${a.others.length === 1 ? 'Ein Eintrag' : `${a.others.length} Einträge`} in „${keep.title}“ zusammengeführt`, [keep.id]);
    notify({ type: 'node_upserted', id: keep.id });
    return keep;
  },
  orphans: () =>
    [...nodes.values()]
      .filter((n) => !n.deleted_at && !isDocument(n.kind) && ![...edges.values()].some((e) => !e.deleted_at && (e.src === n.id || e.dst === n.id)))
      .map((n) => ({ id: n.id, title: n.title, kind: n.kind })),
  unreviewed: () =>
    [...nodes.values()].filter((n) => !n.deleted_at && !n.reviewed).map((n) => ({ id: n.id, title: n.title, kind: n.kind })),
  unread: () => {
    const cutoff = now() - 90 * DAY;
    const used = (n: Node) => Math.max(reads.get(n.id)?.last_at ?? 0, n.updated_at);
    const entries = readsSince >= cutoff ? [] : [...nodes.values()]
      .filter((n) => !n.deleted_at && n.kind !== 'template' && n.kind !== 'skill' && used(n) < cutoff)
      .sort((a, b) => used(a) - used(b))
      .map(brief);
    return { since: readsSince, entries };
  },
  outdated: (): OutdatedEntry[] =>
    [...nodes.values()]
      .filter((n) => !n.deleted_at)
      .map((n) => ({ node: brief(n), issues: pathIssues(n) }))
      .filter((e) => e.issues.length)
      .sort((a, b) => b.issues.filter((i) => i.missing).length - a.issues.filter((i) => i.missing).length),
  missing_links: () => missingLinks(),
  confirm_current: (a) => {
    checkedAt.set(a.id, now());
  },
  choose_project_folder: (a) => {
    const folder = '/Users/alex/' + (projects.get(a.project)?.name.toLowerCase().replace(/\s+/g, '-') ?? 'projekt');
    projectFolders.set(a.project, folder);
    return folder;
  },
  clear_project_folder: (a) => {
    projectFolders.delete(a.project);
  },
  project_context: (a) => projectContext(a.project),
  create_node: (a) => {
    const n = createNode(a.input);
    record(`„${n.title}“ erstellt`, [n.id]);
    notify({ type: 'node_upserted', id: n.id });
    return n;
  },
  update_node: (a) => {
    const n = live(a.id);
    const p = a.patch;
    if (p.title) n.title = p.title.trim();
    if (p.body) n.body = p.body.mode === 'replace' ? p.body.text : p.body.mode === 'append' ? `${n.body}\n\n${p.body.text}` : `${p.body.text}\n\n${n.body}`;
    if (p.kind) n.kind = p.kind;
    if (p.tags_add) n.tags = [...new Set([...n.tags, ...p.tags_add.map((t: string) => t.toLowerCase())])].sort();
    if (p.tags_remove) n.tags = n.tags.filter((t) => !p.tags_remove.includes(t));
    if (p.reviewed !== undefined) n.reviewed = p.reviewed;
    n.rev++;
    n.updated_at = now();
    syncWikilinks(n);
    record(`„${n.title}“ bearbeitet`, [n.id]);
    notify({ type: 'node_upserted', id: n.id });
    return n;
  },
  delete_node: (a) => {
    const n = live(a.id);
    n.deleted_at = now();
    for (const e of edges.values()) if (e.src === n.id || e.dst === n.id) e.deleted_at ??= now();
    record(`„${n.title}“ gelöscht`, [n.id]);
    notify({ type: 'node_deleted', id: n.id });
  },
  link: (a) => {
    live(a.input.src);
    live(a.input.dst);
    const e = addEdge(a.input.src, a.input.dst, a.input.relation ?? 'related_to');
    notify({ type: 'edge_upserted', id: e.id, src: e.src, dst: e.dst });
    return e;
  },
  unlink: (a) => {
    const found = [...edges.values()].filter((e) => !e.deleted_at && ((e.src === a.src && e.dst === a.dst) || (e.src === a.dst && e.dst === a.src)) && (!a.relation || e.relation === a.relation));
    found.forEach((e) => (e.deleted_at = now()));
    if (found[0]) notify({ type: 'edge_deleted', id: found[0].id, src: found[0].src, dst: found[0].dst });
    return found;
  },
  change_sets: (a) => changeSets.slice(0, a.limit ?? 50),
  recent_changes: (a) =>
    changeSets.slice(0, a.limit ?? 50).map((change_set) => ({
      change_set,
      nodes: (touched.get(change_set.id) ?? [])
        .map((nid) => nodes.get(nid))
        .filter((n): n is Node => !!n)
        .map((n) => ({ id: n.id, title: n.title, kind: n.kind })),
    })),
  node_history: (a) => {
    const n = live(a.id);
    return [{ change_set: changeSets.at(-1)!.id, actor_name: userName, at: n.created_at, rev: 1, before: null, after: n }];
  },
  revert: (a) => {
    const cs = changeSets.find((c) => c.id === a.changeSet);
    if (!cs) fail('not_found', t('Änderung nicht gefunden', 'Change not found'));
    cs.reverted_by = 'reverted';
    // An import is the one change the walkthrough takes back, so only it is undone here.
    for (const pid of imported.get(cs.id) ?? []) {
      projects.get(pid)!.deleted_at = now();
      notify({ type: 'project_deleted', id: pid });
    }
    if (imported.has(cs.id)) {
      for (const nid of touched.get(cs.id) ?? []) {
        live(nid).deleted_at = now();
        for (const e of edges.values()) if (e.src === nid || e.dst === nid) e.deleted_at ??= now();
        notify({ type: 'node_deleted', id: nid });
      }
    }
    record('Änderung rückgängig gemacht');
    notify({ type: 'change_set_committed', id: cs.id, actor: USER, summary: cs.summary });
  },
};

export function install() {
  if (state === 'locked') seed();
  seeding = false;
  mockIPC(
    (cmd, payload) => {
      const handler = handlers[cmd];
      if (!handler) throw { code: 'internal', message: `Mock: unbekannter Befehl ${cmd}` };
      return handler((payload ?? {}) as Args);
    },
    { shouldMockEvents: true },
  );
  console.info('[brainmatter] Mock-Backend aktiv (Browser-Dev). Passwort: demo1234');
}
