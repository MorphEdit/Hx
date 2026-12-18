// Several Claude accounts (PRD #487): the `accounts` list and `sharedStore`, the one resolver for every path the
// feature uses, the list's validation, the machine-wide account state (~/.hx/accounts/<key>.json) and the account
// picker. The pure part comes first; the file helpers (state read / write) are at the end.
// Nothing here opens, reads or stores anything inside an account folder: no credential value ever passes through.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hxHome } from './fleet.ts';

export interface Account { name: string; configDir: string }
/** The latest reading of one usage window: utilization 0..1, resetsAt unix seconds, at ms epoch (when read). */
export interface WindowReading { utilization: number; resetsAt: number; at: number }
/** An account's hold: no session starts on it before `until` (ms epoch). */
export interface AccountHold { until: number; reason: string }
/** One account's machine-wide state. `configDir` (resolved) and `name` (the last one seen) are for display only:
 *  the identity is the file, keyed by the resolved folder. `windows` maps a rate-limit type (five_hour, seven_day,
 *  …) to its latest reading. */
export interface AccountState { configDir: string; name?: string; windows: Record<string, WindowReading>; hold?: AccountHold }

export const DEFAULT_SHARED_STORE = '~/.claude';
export const NAME_RULE = /^[a-z0-9][a-z0-9-]*$/;
/** The windows the picker orders by (the highest of them is the account's use). */
export const PICK_WINDOWS = ['five_hour', 'seven_day'];

// --- the resolver: every path of the feature is built here, nowhere else ---

/** `~` (alone, or followed by / or \) expanded from the hx home: HX_HOME when set, else the home folder. */
export function expandHome(p: string): string {
  if (p === '~') return hxHome();
  if (/^~[\\/]/.test(p)) return path.join(hxHome(), p.slice(2));
  return p;
}

/** The absolute path `p` names (`~` expanded from the hx home). */
export function resolvePath(p: string): string {
  return path.resolve(expandHome(p));
}

/** The resolved path in the form two paths are compared in: no trailing separator, lower case on Windows. */
export function normPath(p: string, platform: string = process.platform): string {
  const r = resolvePath(p);
  const trimmed = r.length > path.parse(r).root.length ? r.replace(/[\\/]+$/, '') : r;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/** Whether two spellings name one folder (case-insensitive on Windows). */
export function samePath(a: string, b: string, platform: string = process.platform): boolean {
  return normPath(a, platform) === normPath(b, platform);
}

/** An account's folder, resolved. */
export function accountDir(a: Pick<Account, 'configDir'>): string { return resolvePath(a.configDir); }
/** The shared store, resolved (default ~/.claude). */
export function sharedStoreDir(c: { sharedStore?: string }): string { return resolvePath(c.sharedStore || DEFAULT_SHARED_STORE); }
/** ~/.hx/accounts/: one state file per account. */
export function accountsStateDir(): string { return path.join(hxHome(), '.hx', 'accounts'); }
/** ~/.hx/accounts-shared.json: which account folders `hx accounts share` has run on. */
export function accountsSharedFile(): string { return path.join(hxHome(), '.hx', 'accounts-shared.json'); }
/** ~/.hx/backups/: the backups `hx accounts share` makes. */
export function backupsDir(): string { return path.join(hxHome(), '.hx', 'backups'); }

/** The state file of the account at configDir: <first 16 hex of sha256 of the normalised resolved folder>.json, so
 *  two spellings of one folder (and two repos naming it differently) share one file. */
export function accountStateFile(configDir: string, platform: string = process.platform): string {
  const key = createHash('sha256').update(normPath(configDir, platform)).digest('hex').slice(0, 16);
  return path.join(accountsStateDir(), `${key}.json`);
}

/** Whether a session's transcript written under the account at `fromDir` is visible from the account at `toDir` (#495):
 *  both accounts' `projects` resolve (fs.realpathSync, through junctions and symlinks) to one folder. A `projects`
 *  that is missing or unreadable on either side: not visible. */
export function transcriptVisible(fromDir: string, toDir: string, real: (p: string) => string = realpathSync): boolean {
  try { return samePath(real(path.join(resolvePath(fromDir), 'projects')), real(path.join(resolvePath(toDir), 'projects'))); }
  catch { return false; }
}

// --- validation (pure) ---

/** The configured list ([] when unset or empty: hx behaves as without accounts). */
export function configuredAccounts(c: { accounts?: Account[] }): Account[] {
  return Array.isArray(c.accounts) ? c.accounts : [];
}

/** Whether `accounts` is set: unset, null and [] all mean "no accounts" (hx behaves exactly as without the key). */
export function accountsSet(accounts: unknown): boolean {
  return accounts !== undefined && accounts !== null && !(Array.isArray(accounts) && !accounts.length);
}

/** The rule the list breaks, or null when it is valid. Names unique and matching [a-z0-9][a-z0-9-]*; configDirs
 *  distinct after resolution (case-insensitive on Windows). A configDir equal to sharedStore is allowed. */
export function accountsRule(accounts: unknown, platform: string = process.platform): string | null {
  if (accounts === undefined || accounts === null) return null;
  if (!Array.isArray(accounts)) return 'accounts must be a list of { "name", "configDir" }';
  const names = new Map<string, number>();
  const dirs = new Map<string, string>();
  for (const [i, a] of accounts.entries()) {
    if (!a || typeof a !== 'object' || typeof a.name !== 'string' || typeof a.configDir !== 'string' || !a.configDir.trim())
      return `account ${i + 1} must have a "name" and a "configDir"`;
    if (!NAME_RULE.test(a.name)) return `account name "${a.name}" must match [a-z0-9][a-z0-9-]*`;
    if (names.has(a.name)) return `account names must be unique: "${a.name}" is listed twice`;
    names.set(a.name, i);
    const key = normPath(a.configDir, platform);
    const other = dirs.get(key);
    if (other !== undefined) return `account folders must be distinct: "${other}" and "${a.name}" both use ${resolvePath(a.configDir)}`;
    dirs.set(key, a.name);
  }
  return null;
}

export type StartAccounts = { error: string } | { accounts: Account[]; skipped: string[] };

/** hx run's start: the accounts it uses. An invalid list is an error naming the rule; an account whose folder does
 *  not exist is skipped with one line; none left is an error naming the folders. Login and sharing are not checked. */
export function startAccounts(c: { accounts?: Account[] }, exists: (p: string) => boolean = existsSync): StartAccounts {
  const rule = accountsRule(c.accounts);
  if (rule) return { error: `hx run: the accounts list in .hx/config.json is invalid: ${rule}` };
  const list = configuredAccounts(c);
  const accounts: Account[] = [], skipped: string[] = [];
  for (const a of list) {
    if (exists(accountDir(a))) accounts.push(a);
    else skipped.push(`account ${a.name} skipped: its folder ${accountDir(a)} does not exist`);
  }
  if (list.length && !accounts.length)
    return { error: `hx run: no account folder exists: ${list.map((a) => accountDir(a)).join(', ')}` };
  return { accounts, skipped };
}

// --- the picker (pure) ---

/** A reading that still counts: its reset is ahead of now (ms). */
const live = (r: WindowReading | undefined, now: number): r is WindowReading =>
  !!r && Number.isFinite(r.utilization) && Number.isFinite(r.resetsAt) && r.resetsAt * 1000 > now;

/** The hold in force at now: null when there is none or its `until` has passed. */
export function holdInForce(s: AccountState | undefined, now: number): AccountHold | null {
  const h = s?.hold;
  return h && Number.isFinite(h.until) && h.until > now ? h : null;
}

/** An account's use for ordering: max(5h, 7d) utilization; no reading, or one whose reset has passed, counts as 0. */
export function accountUse(s: AccountState | undefined, now: number): number {
  let u = 0;
  for (const w of PICK_WINDOWS) { const r = s?.windows?.[w]; if (live(r, now)) u = Math.max(u, r.utilization); }
  return u;
}

/** When the account becomes eligible again (ms epoch), or null when it is eligible now: the hold in force and every
 *  known window at or above pauseAt whose reset is ahead must all have passed. */
export function blockedUntil(s: AccountState | undefined, pauseAt: number, now: number): number | null {
  let until: number | null = holdInForce(s, now)?.until ?? null;
  for (const r of Object.values(s?.windows ?? {}))
    if (live(r, now) && r.utilization >= pauseAt) until = Math.max(until ?? 0, r.resetsAt * 1000);
  return until;
}

export interface Pick { eligible: Account[]; earliest?: { account: Account; until: number } }

/** The eligible accounts in pick order (lowest max(5h, 7d) first, ties in config order). When none is eligible,
 *  `earliest` is the account that becomes eligible first and when (ms epoch). states: by account index, or a lookup. */
export function pickAccounts(accounts: Account[], states: (AccountState | undefined)[] | ((a: Account) => AccountState | undefined),
  pauseAt: number, now: number): Pick {
  const stateOf = (a: Account, i: number) => typeof states === 'function' ? states(a) : states[i];
  const rows = accounts.map((a, i) => ({ a, i, s: stateOf(a, i) }));
  const eligible = rows.filter((r) => blockedUntil(r.s, pauseAt, now) === null)
    .sort((x, y) => accountUse(x.s, now) - accountUse(y.s, now) || x.i - y.i).map((r) => r.a);
  if (eligible.length || !accounts.length) return { eligible };
  let earliest: { account: Account; until: number } | undefined;
  for (const r of rows) {
    const until = blockedUntil(r.s, pauseAt, now)!;
    if (!earliest || until < earliest.until) earliest = { account: r.a, until };
  }
  return { eligible, earliest };
}

// --- the account state files ---

function emptyState(configDir: string): AccountState { return { configDir: resolvePath(configDir), windows: {} }; }

/** The account's state; an empty one when its file is missing or unparsable. Only known fields are kept. */
export function readAccountState(configDir: string): AccountState {
  let raw: any;
  try { raw = JSON.parse(readFileSync(accountStateFile(configDir), 'utf8').replace(/^\uFEFF/, '')); } catch { return emptyState(configDir); }
  const s = emptyState(configDir);
  if (raw && typeof raw.name === 'string') s.name = raw.name;
  for (const [w, r] of Object.entries(raw?.windows ?? {}) as [string, any][])
    if (r && typeof r.utilization === 'number' && typeof r.resetsAt === 'number')
      s.windows[w] = { utilization: r.utilization, resetsAt: r.resetsAt, at: typeof r.at === 'number' ? r.at : 0 };
  if (raw?.hold && typeof raw.hold.until === 'number') s.hold = { until: raw.hold.until, reason: String(raw.hold.reason ?? '') };
  return s;
}

/** Write the state through a temp file renamed over it (the temp file is removed when the rename fails). Only the
 *  known fields are written. */
export function writeAccountState(configDir: string, s: AccountState): void {
  const file = accountStateFile(configDir);
  mkdirSync(path.dirname(file), { recursive: true });
  const out: AccountState = { configDir: resolvePath(configDir), ...(s.name ? { name: s.name } : {}), windows: s.windows,
    ...(s.hold ? { hold: { until: s.hold.until, reason: s.hold.reason } } : {}) };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
  try { renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}

/** Record the latest reading of one window for the account (and the name it was seen under). */
export function recordReading(a: Account, window: string, r: { utilization: number; resetsAt: number }, at = Date.now()): AccountState {
  const s = readAccountState(a.configDir);
  s.name = a.name;
  s.windows[window] = { utilization: r.utilization, resetsAt: r.resetsAt, at };
  writeAccountState(a.configDir, s);
  return s;
}

/** Hold the account until h.until unless it already holds a later one (a hold is never shortened); true when written. */
export function writeAccountHold(a: Account, h: AccountHold): boolean {
  const s = readAccountState(a.configDir);
  if (s.hold && s.hold.until >= h.until) return false;
  s.name = a.name;
  s.hold = { until: h.until, reason: h.reason };
  writeAccountState(a.configDir, s);
  return true;
}

/** The account's hold in force at now: null when none, or when its `until` has passed. */
export function readAccountHold(configDir: string, now = Date.now()): AccountHold | null {
  return holdInForce(readAccountState(configDir), now);
}

// --- a run's accounts (#491): which accounts hx run uses and the pick before each session ---

/** The accounts a run uses: [] without `accounts`, and [] when the agent CLI cannot run on an account (`accountEnv`
 *  unset: accounts are ignored, one line). With accounts and the shell's own CLAUDE_CONFIG_DIR set, one line says
 *  hx's per-session folder wins. `accounts` is the list hx run's start kept (startAccounts: existing folders). */
export function runAccounts(accounts: Account[], agent: { name: string; accountEnv?: unknown }, env: NodeJS.ProcessEnv,
  log: (line: string) => void): Account[] {
  if (!accounts.length) return [];
  if (!agent.accountEnv) { log(`accounts: ignored — agentCli is ${agent.name}, accounts work with claude only`); return []; }
  if (env.CLAUDE_CONFIG_DIR) log(`accounts: CLAUDE_CONFIG_DIR is set in this shell (${env.CLAUDE_CONFIG_DIR}) — each session gets its account's folder instead`);
  return accounts;
}

export interface AccountPicker {
  /** The accounts whose folder still exists: eligible ones in pick order, then the others by when they become
   *  eligible (soonest first). A folder gone since the last pick is skipped with one line (again if it comes back
   *  and goes again). */
  order(): Account[];
  /** The account a new session runs on: `prefer` when it is still eligible (the budget gate's fit), else the first of
   *  order(); undefined when no account folder is left. */
  pick(prefer?: string): Account | undefined;
  /** The usable accounts eligible now, in pick order (#495: the account a cut-off session goes on with). */
  eligible(): Account[];
  /** When no usable account is eligible: the one that becomes eligible first and when (ms epoch) (#492). Undefined
   *  while one is eligible, or when no account is usable (folders gone, or every one skipped). */
  earliest(): { account: Account; until: number } | undefined;
}

export function accountPicker(accounts: Account[], pauseAt: number, log: (line: string) => void,
  o: { exists?: (p: string) => boolean; state?: (a: Account) => AccountState; now?: () => number; skip?: (a: Account) => boolean } = {}): AccountPicker {
  const exists = o.exists ?? existsSync, state = o.state ?? ((a: Account) => readAccountState(a.configDir)), now = o.now ?? Date.now;
  const gone = new Set<string>();
  // skip: an account out of this run (its login failed, #492): never picked, never logged as gone
  const usable = () => accounts.filter((a) => !o.skip?.(a)).filter((a) => {
    const ok = exists(accountDir(a));
    if (ok) gone.delete(a.name);
    else if (!gone.has(a.name)) { gone.add(a.name); log(`account ${a.name} skipped: its folder ${accountDir(a)} no longer exists`); }
    return ok;
  });
  const ranked = () => {
    const list = usable(), t = now();
    const states = new Map(list.map((a) => [a.name, state(a)]));
    const { eligible } = pickAccounts(list, (a) => states.get(a.name), pauseAt, t);
    const rest = list.filter((a) => !eligible.includes(a))
      .map((a, i) => ({ a, i, until: blockedUntil(states.get(a.name), pauseAt, t) ?? 0 }))
      .sort((x, y) => x.until - y.until || x.i - y.i).map((r) => r.a);
    return { eligible, all: [...eligible, ...rest] };
  };
  return {
    order: () => ranked().all,
    pick: (prefer) => {
      const r = ranked();
      return (prefer ? r.eligible.find((a) => a.name === prefer) : undefined) ?? r.all[0];
    },
    eligible: () => ranked().eligible,
    earliest: () => {
      const list = usable(), t = now();
      const states = new Map(list.map((a) => [a.name, state(a)]));
      return pickAccounts(list, (a) => states.get(a.name), pauseAt, t).earliest;
    },
  };
}

// --- each account as a row (#496): hx status, hx accounts and the dashboards ---

/** One usage window of a row: the percent used (whole number) and when it resets (ms epoch); both null (shown `–`)
 *  when the window has no reading or its reset has passed. */
export interface AccountWindowRow { pct: number | null; resetsAt: number | null }
/** One account as hx status, hx accounts and the dashboards show it. `held`: until a time (ms epoch) from the account's
 *  state, or `restart` for the runner's in-memory `login failed` hold; null when not held. `sessions`: the live
 *  runner's sessions on it. */
export interface AccountRow {
  name: string; configDir: string;
  fiveHour: AccountWindowRow; sevenDay: AccountWindowRow;
  held: { until: number | 'restart'; reason: string } | null;
  sessions: { number: number; kind: string }[];
}
/** What a row needs of the runner's live.json: only a running runner's (its sessions, its in-memory holds). */
export interface LiveAccounts { sessions?: unknown; accountHolds?: unknown }

const validDate = (ms: number) => Number.isFinite(new Date(ms).getTime());
/** A window's row: null (`–`) without a reading, with its reset passed, or with a value no reading has (a negative
 *  use, a reset beyond the dates JavaScript can show). */
const windowRow = (r: WindowReading | undefined, now: number): AccountWindowRow =>
  live(r, now) && r.utilization >= 0 && validDate(r.resetsAt * 1000)
    ? { pct: Math.round(r.utilization * 100), resetsAt: r.resetsAt * 1000 } : { pct: null, resetsAt: null };

/** One row per configured account (config order), from the account states, the running runner's live.json (null when
 *  no runner is up) and now. A damaged live.json entry is ignored. Pure. */
export function accountRows(accounts: Account[], state: (a: Account) => AccountState | undefined, liveState: LiveAccounts | null,
  now: number): AccountRow[] {
  const sessions = Array.isArray(liveState?.sessions) ? liveState.sessions as any[] : [];
  const holds = Array.isArray(liveState?.accountHolds) ? liveState.accountHolds as any[] : [];
  return accounts.map((a) => {
    const s = state(a);
    const mem = holds.find((h) => h && typeof h === 'object' && h.account === a.name);
    const h = holdInForce(s, now);
    const held = mem ? { until: 'restart' as const, reason: typeof mem.reason === 'string' && mem.reason ? mem.reason : 'login failed' }
      : h ? { until: h.until, reason: h.reason } : null;
    return {
      name: a.name, configDir: accountDir(a),
      fiveHour: windowRow(s?.windows?.five_hour, now), sevenDay: windowRow(s?.windows?.seven_day, now), held,
      sessions: sessions.filter((x) => x && typeof x === 'object' && x.account === a.name && Number.isFinite(x.number))
        .map((x) => ({ number: x.number, kind: typeof x.kind === 'string' ? x.kind : '' })),
    };
  });
}

/** The rows of the configured accounts, their states read from ~/.hx/accounts/; [] without accounts (or an invalid list). */
export function readAccountRows(c: { accounts?: Account[] }, liveState: LiveAccounts | null, now = Date.now()): AccountRow[] {
  if (accountsRule(c.accounts)) return [];
  return accountRows(configuredAccounts(c), (a) => readAccountState(a.configDir), liveState, now);
}

/** A reset time: the clock time (HH:MM) within the next 24 h, else the date and clock time. */
export function resetText(ms: number, now: number): string {
  const d = new Date(ms);
  if (!validDate(ms)) return '–';
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return ms - now < 86_400_000 ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
}

const windowText = (label: string, w: AccountWindowRow, now: number) =>
  w.pct === null || w.resetsAt === null ? `${label} –` : `${label} ${w.pct}% resets ${resetText(w.resetsAt, now)}`;

/** A row's text after its name: `5h 42% resets 14:05 · 7d – · held until 14:05 (usage limit reached) · 1 session (#12 impl)`. */
export function accountRowText(r: AccountRow, now: number): string {
  const held = r.held ? `held until ${r.held.until === 'restart' ? 'restart' : resetText(r.held.until, now)} (${r.held.reason})` : 'not held';
  const ss = r.sessions.length ? `${r.sessions.length} session${r.sessions.length === 1 ? '' : 's'} (${r.sessions.map((s) => `#${s.number}${s.kind ? ` ${s.kind}` : ''}`).join(', ')})` : 'no session';
  return [windowText('5h', r.fiveHour, now), windowText('7d', r.sevenDay, now), held, ss].join(' · ');
}

/** The lines of hx status's accounts block (and hx accounts): `accounts <name>  <row text>`, the names padded to one
 *  width, later rows indented under the first. [] without rows. */
export function accountLines(rows: AccountRow[], now: number, head = 'accounts '): string[] {
  const w = Math.max(0, ...rows.map((r) => r.name.length));
  return rows.map((r, i) => `${i ? ' '.repeat(head.length) : head}${r.name.padEnd(w)}  ${accountRowText(r, now)}`);
}

/** The machine's accounts over several repos' rows (the fleet page): one row per account folder (case-insensitive on
 *  Windows), the first repo's name for it, the sessions of every repo, held when any repo shows it held (`restart`
 *  wins, else the latest until). */
export function machineAccountRows(perRepo: AccountRow[][], platform: string = process.platform): AccountRow[] {
  const out = new Map<string, AccountRow>();
  for (const rows of perRepo) for (const r of rows) {
    const key = normPath(r.configDir, platform), seen = out.get(key);
    if (!seen) { out.set(key, { ...r, sessions: [...r.sessions] }); continue; }
    seen.sessions.push(...r.sessions);
    const later = (x: AccountRow['held'], y: AccountRow['held']) => !x ? y : !y ? x : x.until === 'restart' ? x : y.until === 'restart' ? y : x.until >= y.until ? x : y;
    seen.held = later(seen.held, r.held);
  }
  return [...out.values()];
}
