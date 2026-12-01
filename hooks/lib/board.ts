import { atom, read, update } from "claude-code";
import type { EngineInterface } from "claude-code";

import type { SessionAction, SessionCard } from "../../types";
import type { AutoFinishMarks, Nudge, Nudges } from "./auto-finish";
import {
  AUTO_FINISH_ACTION,
  AUTO_FINISH_OFF_MESSAGE,
  autoFinishStepOf,
  isAutoFinishOn,
  nudgeAfter,
} from "./auto-finish";
import { classify } from "./classify";
import {
  ARCHIVE_SESSION,
  SEND_TO_SESSION,
  ANSWER_CHECK_MS,
  ANSWER_PICKUP_MS,
  inboxDir,
  host,
  PANE,
  PANE_COLUMNS,
  PENDING_MS,
  READ_CONCURRENCY,
  READS_PER_POLL,
  STORE_KEYS,
  log,
  instanceKey,
  discoverHost,
  findInstance,
  LEADER_VERSION,
  LEASE_EXPIRES_MS,
  LEASE_SETTLE_MS,
  LEGACY_ENDS_KEY,
  LOAD_DEBOUNCE_MS,
  MINUTE_MS,
  PUBLISH_DEADLINE_MS,
} from "./config";
import type { PrStore, TicketStore } from "./enrich";
import {
  isOpenPr,
  isSetUpInAppOf,
  prBadgesOf,
  readPrs,
  readTickets,
  refreshPrs,
  refreshTickets,
} from "./enrich";
import { answerOpenQuestion, questionMarkPathOf } from "./open-question";
import type { ProjectProfile } from "./project";
import {
  claim,
  projectRootOf,
  readProjects,
  refreshProjects,
  ticketPatternOf,
} from "./project";
import type { Ranking } from "./ranking";
import {
  hasRankingFile,
  loadRanking,
  readingFingerprintOf,
  writeRanking,
} from "./ranking";
import type { LeaseFile } from "./lease";
import { isLease, keepLeading, publishWatch, releaseLease } from "./lease";
import type { Live } from "./transcript";
import {
  loadLive,
  projectOf,
  sessionDirs,
  startedFrom,
  ticketOf,
  titleOf,
  transcriptPath,
} from "./transcript";
import type { VerdictContext, VerdictStore } from "./verdict";
import {
  SILENT_STOP,
  judge,
  readVerdicts,
  verdictKeyOf,
  writeVerdicts,
} from "./verdict";

export const cards = atom({ plugin: "claudetower", key: "cards" } as const, []);
export const isOpen = atom(
  { plugin: "claudetower", key: "isOpen" } as const,
  true,
);
export const draftRows = atom(
  { plugin: "claudetower", key: "draftRows" } as const,
  0,
);
export const composing = atom(
  { plugin: "claudetower", key: "composing" } as const,
  "",
);
export const needsSetup = atom(
  { plugin: "claudetower", key: "needsSetup" } as const,
  false,
);
export const collapsedGroups = atom(
  { plugin: "claudetower", key: "collapsedGroups" } as const,
  {},
);
export const clickLayersFailedAt = atom(
  { plugin: "claudetower", key: "clickLayersFailedAt" } as const,
  0,
);
export const pending = atom(
  { plugin: "claudetower", key: "pending" } as const,
  {},
);
export const autoFinish = atom(
  { plugin: "claudetower", key: "autoFinish" } as const,
  {},
);

type Stores = {
  verdicts: VerdictStore;
  tickets: TicketStore;
  prs: PrStore;
  projects: Record<string, ProjectProfile>;
  ranking: Ranking;
  autoFinish: AutoFinishMarks;
};

type Enriched = Live & { context: VerdictContext; ticket: string };

const reading = new Set<string>();
let loadRun = 0;
let loadRuns = 0;
const publishing = publishWatch(PUBLISH_DEADLINE_MS);
let isDirty = false;
let isLeader = false;
let boardSeenAt = 0;
let inboxSeenAt = -1;
let watched: string[] = [];
let lastSeen = "";
let draftText = "";
let areClickLayersShown = true;

async function readStores($: EngineInterface): Promise<Stores> {
  const [verdicts, tickets, prs, projects, ranking, autoFinish] =
    await Promise.all([
      readVerdicts($),
      readTickets($),
      readPrs($),
      readProjects($),
      loadRanking($),
      readAutoFinishMarks($),
    ]);
  return { verdicts, tickets, prs, projects, ranking, autoFinish };
}

const enrich = (live: Live[], stores: Stores): Enriched[] => {
  const rankingFingerprint = readingFingerprintOf(stores.ranking);
  return live.map((one) => {
    const project = stores.projects[projectRootOf(one.s)];
    const badges = prBadgesOf(one.s.prs, stores.prs);
    const openPrs = badges
      .filter((pr) => isOpenPr(pr.state))
      .map((pr) => pr.number);
    const closedPrs = badges
      .filter((pr) => !isOpenPr(pr.state))
      .map((pr) => `#${pr.number} ${pr.state}`);
    const ticket = ticketOf(one.s, ticketPatternOf(project));
    const info = stores.tickets[ticket];
    const isSetUpInApp = isSetUpInAppOf(one.s, stores.prs);
    return {
      ...one,
      ticket,
      context: {
        openPrs,
        closedPrs,
        project,
        ticket: ticket && info ? { ...info, id: ticket } : null,
        ranking: stores.ranking,
        rankingFingerprint,
        isAutoFinish: isAutoFinishOn(
          stores.autoFinish,
          one.s.sessionId,
          isSetUpInApp,
        ),
        isSetUpInApp,
      },
    };
  });
};

const keyOf = (one: Enriched) => verdictKeyOf(one, one.context);

const openChildIdsOf = (id: string, liveIds: Set<string>) =>
  (startedFrom.get(id) ?? [])
    .map((child) => child.id)
    .filter((childId) => liveIds.has(childId));

const cardOf = (
  one: Enriched,
  now: number,
  stores: Stores,
  liveIds: Set<string>,
): SessionCard => {
  const { s, end, ticket } = one;
  const stored = stores.verdicts[s.sessionId];
  const current =
    stored?.key === keyOf(one)
      ? stored.verdict
      : end.isStopped && end.lastText === ""
        ? SILENT_STOP
        : null;
  const info = stores.tickets[ticket];
  const verdict = current ?? stored?.verdict ?? null;
  const isOfferStale = verdict?.isOfferCurrent === false;
  return classify(
    {
      id: s.sessionId,
      cliId: s.cliSessionId ?? "",
      title: titleOf(s, ticket),
      project: projectOf(s),
      ticket,
      ticketStatus: info?.status ?? "",
      ticketPriority: info?.isOpen ? info.priority : 0,
      prs: prBadgesOf(s.prs, stores.prs),
      uncommittedFiles: end.uncommittedFiles,
      question: isOfferStale ? "" : end.question,
      options: isOfferStale ? [] : end.options,
      isAsking: end.isAsking === true,
      isRunning: !end.isStopped,
      isScheduled: Boolean(s.scheduledTaskId),
      ageMs: now - end.lastAt,
      lastAt: end.lastAt,
      verdict,
      isRereading: end.isStopped && current === null,
      isAutoFinish: one.context.isAutoFinish,
      isSetUpInApp: one.context.isSetUpInApp,
      childIds: openChildIdsOf(s.sessionId, liveIds),
    },
    stores.ranking,
  );
};

async function prunePending(
  $: EngineInterface,
  shown: SessionCard[],
  now: number,
) {
  await update($, pending, (current) =>
    Object.fromEntries(
      Object.entries(current).filter(
        ([id, at]) =>
          now - at < PENDING_MS &&
          (shown.find((card) => card.id === id)?.lastAt ?? 0) < at,
      ),
    ),
  );
}

async function build($: EngineInterface, live: Live[], now: number) {
  const stores = await readStores($);
  const enriched = enrich(live, stores);
  const liveIds = new Set(live.map(({ s }) => s.sessionId));
  const built = enriched
    .map((one) => cardOf(one, now, stores, liveIds))
    .sort((a, b) => b.score - a.score);
  await update($, cards, () => built);
  await prunePending($, built, now);
  return { stores, enriched, built };
}

async function readNewVerdicts(
  $: EngineInterface,
  enriched: Enriched[],
  verdicts: VerdictStore,
) {
  const unread = enriched
    .filter(
      (one) =>
        one.end.isStopped &&
        one.end.lastText !== "" &&
        verdicts[one.s.sessionId]?.key !== keyOf(one) &&
        !reading.has(one.s.sessionId),
    )
    .sort((a, b) => b.end.lastAt - a.end.lastAt)
    .slice(0, READS_PER_POLL);
  const fresh: VerdictStore = {};
  for (let index = 0; index < unread.length; index += READ_CONCURRENCY)
    await Promise.all(
      unread.slice(index, index + READ_CONCURRENCY).map(async (one) => {
        const key = keyOf(one);
        if (!(await claim($, `verdict:${one.s.sessionId}:${key}`))) return;
        reading.add(one.s.sessionId);
        try {
          const verdict = await judge($, one, one.context);
          if (verdict) fresh[one.s.sessionId] = { key, verdict };
        } catch (error) {
          log($, `could not read "${one.s.title}": ${String(error)}`);
        } finally {
          reading.delete(one.s.sessionId);
        }
      }),
    );
  return fresh;
}

const runningInBackground = new Set<string>();

function inBackground(
  $: EngineInterface,
  name: string,
  work: () => Promise<void>,
) {
  if (runningInBackground.has(name)) return;
  runningInBackground.add(name);
  void work()
    .catch((error: unknown) =>
      log($, `${name} refresh failed: ${String(error)}`),
    )
    .finally(() => runningInBackground.delete(name));
}

export async function load($: EngineInterface) {
  if (!(await findInstance($))) return;
  if (!isLeader) {
    await followBoard($);
    return;
  }
  publishing.requested(Date.now());
  if (loadRun) {
    isDirty = true;
    return;
  }
  const run = ++loadRuns;
  loadRun = run;
  try {
    await loadAsLeader($, run);
  } finally {
    if (loadRun === run) loadRun = 0;
  }
  if (isDirty && !loadRun) {
    isDirty = false;
    await $.clock.sleep(LOAD_DEBOUNCE_MS);
    await load($);
  }
}

async function loadAsLeader($: EngineInterface, run: number) {
  const now = Date.now();
  const live = await loadLive($, now);
  const { stores, enriched, built } = await build($, live, now);
  if (run !== loadRun || !isLeader) return;
  if (await writeBoard($, built)) publishing.published();
  inBackground($, "projects", () => refreshProjects($, live));
  inBackground($, "tickets", () =>
    refreshTickets(
      $,
      enriched.flatMap((one) =>
        one.ticket && one.context.project
          ? [{ id: one.ticket, profile: one.context.project }]
          : [],
      ),
    ),
  );
  inBackground($, "prs", () => refreshPrs($, live));
  inBackground($, "auto-finish", () => driveAutoFinish($, built));
  inBackground($, "verdicts", async () => {
    const fresh = await readNewVerdicts($, enriched, stores.verdicts);
    if (Object.keys(fresh).length === 0) return;
    await writeVerdicts($, fresh, new Set(live.map(({ s }) => s.sessionId)));
    await load($);
  });
  watched = [
    ...(await sessionDirs($)),
    ...live.map(({ s }) => transcriptPath(s)),
  ];
}

export async function loadOnChange($: EngineInterface) {
  if (!isLeader || watched.length === 0 || loadRun) return;
  const stats = await $.process.run(["/usr/bin/stat", "-f", "%Fm", ...watched]);
  const seen = stats.stdout;
  if (seen === lastSeen) return;
  const isFirst = lastSeen === "";
  lastSeen = seen;
  if (!isFirst) await load($);
}

const leasePath = () =>
  `${host.home}/.claude/claudetower/leases/${host.instance}.json`;
const boardPath = () =>
  `${host.home}/.claude/claudetower/boards/${host.instance}.json`;

async function makeParentDir($: EngineInterface, path: string) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  if (await $.fs.exists(dir)) return;
  const made = await $.process.run(["/bin/mkdir", "-p", dir]);
  if (made.exitCode !== 0)
    log($, `could not create ${dir}: ${made.stderr.trim()}`);
}

async function readJson($: EngineInterface, path: string) {
  if (!(await $.fs.exists(path))) return null;
  const text = await $.fs.read(path);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    log($, `ignoring unreadable ${path}: ${String(error)}`);
    return null;
  }
}

function leaseFileOf($: EngineInterface): LeaseFile {
  return {
    read: async () => {
      const value = await readJson($, leasePath());
      return isLease(value) ? value : null;
    },
    write: async (lease) => {
      await makeParentDir($, leasePath());
      await $.fs.write(leasePath(), JSON.stringify(lease));
    },
    settle: () => $.clock.sleep(LEASE_SETTLE_MS),
  };
}

const HAND_OFF_MS = 2 * LEASE_EXPIRES_MS;
const handedOff = new Set<string>();
let handOffUntil = 0;

async function handOffBoard($: EngineInterface, card: SessionCard) {
  if (handedOff.has(card.id)) return;
  handedOff.add(card.id);
  log(
    $,
    `handing off the board so another session can archive "${card.title}"`,
  );
  handOffUntil = Date.now() + HAND_OFF_MS;
  isLeader = false;
  await releaseLease(leaseFileOf($), host.selfCliId, LEADER_VERSION);
}

export async function leaseTick($: EngineInterface) {
  if (!host.selfCliId || !(await findInstance($))) return;
  if (Date.now() < handOffUntil) {
    isLeader = false;
    return;
  }
  const wasLeader = isLeader;
  const now = Date.now();
  const leading = await keepLeading(
    leaseFileOf($),
    host.selfCliId,
    now,
    LEASE_EXPIRES_MS,
    LEADER_VERSION,
    publishing,
  );
  if (leading === "stuck") {
    log(
      $,
      `giving up the board: no refresh has published it for ${Math.round(publishing.waitedMs(now) / 1000)}s`,
    );
    isLeader = false;
    loadRun = 0;
    isDirty = false;
    publishing.published();
    handOffUntil = now + HAND_OFF_MS;
    return;
  }
  isLeader = leading === "lead";
  if (!isLeader) return;
  if (!wasLeader) {
    publishing.published();
    log($, "leading the board for this instance");
    await $.store.delete(instanceKey(LEGACY_ENDS_KEY));
  }
  const refresh = wasLeader ? loadOnChange($) : load($);
  void refresh.catch((error: unknown) =>
    log($, `could not refresh the board: ${String(error)}`),
  );
}

async function writeBoard($: EngineInterface, built: SessionCard[]) {
  const path = boardPath();
  const draft = `${path}.${host.selfCliId}.tmp`;
  await makeParentDir($, path);
  await $.fs.write(draft, JSON.stringify({ at: Date.now(), cards: built }));
  const moved = await $.process.run(["/bin/mv", "-f", draft, path]);
  if (moved.exitCode !== 0)
    log($, `could not publish the board: ${moved.stderr.trim()}`);
  return moved.exitCode === 0;
}

async function showCards($: EngineInterface, shown: SessionCard[]) {
  await update($, cards, () => shown);
  await prunePending($, shown, Date.now());
}

export async function followBoard($: EngineInterface) {
  if (isLeader || !host.instance) return;
  const path = boardPath();
  if (!(await $.fs.exists(path))) return;
  const { mtimeMs } = await $.fs.stat(path);
  if (mtimeMs === boardSeenAt) return;
  const board = (await readJson($, path)) as { cards?: SessionCard[] } | null;
  if (!board?.cards) return;
  boardSeenAt = mtimeMs;
  await showCards($, board.cards);
}

const SEND_URL_TO_PID = `ObjC.import("AppKit");
function run(argv) {
  const pid = Number(argv[0]);
  const code = (text) => [...text].reduce((n, c) => (n << 8) | c.charCodeAt(0), 0);
  const event = $.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(
    code("GURL"), code("GURL"), $.NSAppleEventDescriptor.descriptorWithProcessIdentifier(pid), -1, 0);
  event.setParamDescriptorForKeyword($.NSAppleEventDescriptor.descriptorWithString(argv[1]), code("----"));
  const error = Ref();
  event.sendEventWithOptionsTimeoutError(1, 10, error);
  if (error[0] && !error[0].isNil()) throw new Error(ObjC.unwrap(error[0].localizedDescription));
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app.isNil()) app.activateWithOptions(0);
}`;

async function openInOwnApp($: EngineInterface, url: string) {
  if (!host.appPid) return false;
  const sent = await $.process.run([
    "/usr/bin/osascript",
    "-l",
    "JavaScript",
    "-e",
    SEND_URL_TO_PID,
    host.appPid,
    url,
  ]);
  if (sent.exitCode !== 0)
    log($, `could not open ${url} in this app: ${sent.stderr.trim()}`);
  return sent.exitCode === 0;
}

export async function openSession($: EngineInterface, id: string) {
  const url = `claude://claude.ai/epitaxy/${id}`;
  if (await openInOwnApp($, url)) return;
  const opened = await $.process.run(["open", url]);
  if (opened.exitCode !== 0)
    $.ui.toast(`Could not open the session: ${opened.stderr.trim()}`);
}

const ARCHIVE_ACTION: SessionAction = {
  label: "Archive",
  message: "Archive this session.",
};

async function archiveDirectly($: EngineInterface, card: SessionCard) {
  const input = {
    session_id: card.id,
    reason: card.verdict?.waitingFor || "Finished with nothing left to do",
  };
  const { decision } = await $.tool.check({ tool: ARCHIVE_SESSION, input });
  if (decision !== "allow") return false;
  const archived = await $.tool.call({ tool: ARCHIVE_SESSION, ...input });
  if (archived.deny !== undefined || archived.isError) {
    log(
      $,
      `could not archive "${card.title}": ${archived.deny ?? archived.text ?? "no answer"}`,
    );
    return false;
  }
  await update($, cards, (list) => list.filter((one) => one.id !== card.id));
  return true;
}

export async function archiveSession($: EngineInterface, card: SessionCard) {
  const isArchived = await archiveDirectly($, card).catch((error: unknown) => {
    log($, `could not archive "${card.title}": ${String(error)}`);
    return false;
  });
  if (!isArchived) startAction($, card, ARCHIVE_ACTION);
}

export async function readAutoFinishMarks($: EngineInterface) {
  return ((await $.store.get(instanceKey(STORE_KEYS.autoFinish))) ??
    {}) as AutoFinishMarks;
}

async function readNudges($: EngineInterface) {
  return ((await $.store.get(instanceKey(STORE_KEYS.nudges))) ?? {}) as Nudges;
}

const withoutIds = <T>(record: Record<string, T>, ids: Set<string>) =>
  Object.fromEntries(Object.entries(record).filter(([id]) => !ids.has(id)));

async function forgetAutoFinish($: EngineInterface, ids: Set<string>) {
  const [marks, nudges] = await Promise.all([
    readAutoFinishMarks($),
    readNudges($),
  ]);
  const kept = withoutIds(marks, ids);
  await $.store.set(instanceKey(STORE_KEYS.autoFinish), kept);
  await $.store.set(instanceKey(STORE_KEYS.nudges), withoutIds(nudges, ids));
  await update($, autoFinish, () => kept);
}

async function writeNudge($: EngineInterface, id: string, nudge: Nudge) {
  await $.store.set(instanceKey(STORE_KEYS.nudges), {
    ...(await readNudges($)),
    [id]: nudge,
  });
}

export async function setAutoFinish(
  $: EngineInterface,
  id: string,
  isOn: boolean,
  hold?: Nudge,
) {
  await forgetAutoFinish($, new Set([id]));
  if (isOn && hold) await writeNudge($, id, hold);
  const marks = {
    ...(await readAutoFinishMarks($)),
    [id]: isOn ? Date.now() : -Date.now(),
  };
  await $.store.set(instanceKey(STORE_KEYS.autoFinish), marks);
  await update($, autoFinish, () => marks);
  void load($).catch((error: unknown) =>
    log($, `could not refresh after auto-finish changed: ${String(error)}`),
  );
}

async function kickOff($: EngineInterface, card: SessionCard, hold: Nudge) {
  const isDelivered =
    (await deliver($, card, AUTO_FINISH_ACTION.message)) ||
    (await sendThroughApp($, card, AUTO_FINISH_ACTION.message));
  if (!isDelivered) {
    log(
      $,
      `auto-finish: could not reach "${card.title}"; the board retries later`,
    );
    return;
  }
  await writeNudge($, card.id, {
    ...hold,
    at: Date.now(),
    isDelivered: true,
    hasStarted: true,
  });
}

async function windDown($: EngineInterface, card: SessionCard) {
  const isDelivered =
    (await deliver($, card, AUTO_FINISH_OFF_MESSAGE)) ||
    (await sendThroughApp($, card, AUTO_FINISH_OFF_MESSAGE));
  if (!isDelivered)
    $.ui.toast(
      `Could not reach "${card.title}" to turn off its auto-merge and archive-on-close`,
    );
}

export async function turnAutoFinishOff($: EngineInterface, id: string) {
  const card = (await readCards($)).find((one) => one.id === id);
  const hasStarted = (await readNudges($))[id]?.hasStarted === true;
  await setAutoFinish($, id, false);
  if (!card || card.isScheduled) return;
  if (!hasStarted && !card.prs.some((pr) => isOpenPr(pr.state))) return;
  inBackground($, `auto-finish wind-down ${id}`, () => windDown($, card));
}

export async function toggleAutoFinish($: EngineInterface, id: string) {
  const card = (await readCards($)).find((one) => one.id === id);
  const isOn = !isAutoFinishOn(
    await readAutoFinishMarks($),
    id,
    card?.isSetUpInApp === true,
  );
  if (!isOn) {
    await turnAutoFinishOff($, id);
    return;
  }
  if (
    !card ||
    card.cliId === host.selfCliId ||
    card.isScheduled ||
    card.isSetUpInApp
  ) {
    await setAutoFinish($, id, isOn);
    return;
  }
  const hold: Nudge = {
    forTurn: card.lastAt,
    at: Date.now(),
    count: 1,
    isDelivered: false,
  };
  await setAutoFinish($, id, true, hold);
  inBackground($, `auto-finish kickoff ${id}`, () => kickOff($, card, hold));
}

export function readAutoFinish($: EngineInterface) {
  return read($, autoFinish);
}

async function followAutoFinish($: EngineInterface) {
  const marks = await readAutoFinishMarks($);
  await update($, autoFinish, () => marks);
}

async function sendThroughApp(
  $: EngineInterface,
  card: SessionCard,
  message: string,
) {
  if (card.cliId === host.selfCliId || !card.cliId) return false;
  const input = { session_id: card.id, message };
  const { decision } = await $.tool.check({ tool: SEND_TO_SESSION, input });
  if (decision !== "allow") {
    log(
      $,
      `auto-finish: not allowed to message "${card.title}" through the app`,
    );
    return false;
  }
  await expectRelay($, card.cliId, message);
  const sent = await $.tool.call({ tool: SEND_TO_SESSION, ...input });
  const isSent =
    sent.deny === undefined &&
    /delivery: (delivered|queued)|can still pick it up later/.test(
      sent.text ?? "",
    );
  if (!isSent)
    log(
      $,
      `could not message "${card.title}" through the app: ${sent.deny ?? sent.text ?? "no answer"}`,
    );
  return isSent;
}

async function takeAutoFinishStep(
  $: EngineInterface,
  card: SessionCard,
  step: "archive" | "nudge",
) {
  log($, `auto-finish: ${step} "${card.title}"`);
  if (step === "nudge")
    return (
      (await deliver($, card, AUTO_FINISH_ACTION.message)) ||
      sendThroughApp($, card, AUTO_FINISH_ACTION.message)
    );
  if (card.cliId === host.selfCliId) return false;
  return archiveDirectly($, card).catch((error: unknown) => {
    log($, `could not archive "${card.title}": ${String(error)}`);
    return false;
  });
}

async function passAutoFinishToChildren(
  $: EngineInterface,
  built: SessionCard[],
  marks: AutoFinishMarks,
) {
  const now = Date.now();
  const children = built
    .filter((card) => card.isAutoFinish)
    .flatMap((card) => card.childIds)
    .filter((id) => !(id in marks));
  if (children.length === 0) return marks;
  log($, `auto-finish: passing on to ${children.length} child sessions`);
  const passed = {
    ...marks,
    ...Object.fromEntries(children.map((id) => [id, now])),
  };
  await $.store.set(instanceKey(STORE_KEYS.autoFinish), passed);
  await update($, autoFinish, () => passed);
  return passed;
}

async function driveAutoFinish($: EngineInterface, built: SessionCard[]) {
  const marks = await passAutoFinishToChildren(
    $,
    built,
    await readAutoFinishMarks($),
  );
  const marked = Object.keys(marks);
  if (marked.length === 0 && !built.some((card) => card.isAutoFinish)) return;
  const shown = new Set(built.map((card) => card.id));
  const gone = new Set(marked.filter((id) => !shown.has(id)));
  if (built.length > 0 && gone.size > 0) await forgetAutoFinish($, gone);
  const nudges = await readNudges($);
  const now = Date.now();
  const due = built.flatMap((card) => {
    const step = autoFinishStepOf(card, nudges[card.id], now);
    if (step === "archive" && card.cliId === host.selfCliId) {
      void handOffBoard($, card).catch((error: unknown) =>
        log($, `could not hand off the board: ${String(error)}`),
      );
      return [];
    }
    return step === "wait" ? [] : [{ card, step }];
  });
  if (due.length === 0) return;
  const taken = await Promise.all(
    due.map(async ({ card, step }) => {
      const isDelivered = await takeAutoFinishStep($, card, step).catch(
        (error: unknown) => {
          log(
            $,
            `auto-finish could not reach "${card.title}": ${String(error)}`,
          );
          return false;
        },
      );
      if (!isDelivered) log($, `auto-finish: "${card.title}" did not pick up`);
      return [
        card.id,
        nudgeAfter(nudges[card.id], card, step, isDelivered, now),
      ] as const;
    }),
  );
  const stored = await readNudges($);
  await $.store.set(instanceKey(STORE_KEYS.nudges), {
    ...stored,
    ...Object.fromEntries(
      taken.map(([id, nudge]) => [
        id,
        stored[id]?.hasStarted && !nudge.hasStarted
          ? { ...nudge, isDelivered: true, hasStarted: true }
          : nudge,
      ]),
    ),
  });
}

async function paneClosedKey($: EngineInterface) {
  return `${STORE_KEYS.paneClosed}/${await $.session.id()}`;
}

export async function setPaneOpen($: EngineInterface, value: boolean) {
  await update($, isOpen, () => value);
  const key = await paneClosedKey($);
  if (value) await $.store.delete(key);
  else await $.store.set(key, true);
}

export async function openPane($: EngineInterface) {
  await setPaneOpen($, true);
  await $.ui.open({ id: PANE, title: "claudetower", columns: PANE_COLUMNS });
}

async function refreshSetupState($: EngineInterface) {
  const isNeeded = (await findInstance($)) !== "" && !(await hasRankingFile($));
  await update($, needsSetup, () => isNeeded);
  return isNeeded;
}

let isPanelAsked = false;

export function markPanelAsked() {
  isPanelAsked = true;
}

async function showSetupBand($: EngineInterface, isUp: boolean) {
  if (!isPanelAsked && isUp) await $.ui.close({ id: PANE });
}

export function readNeedsSetup($: EngineInterface) {
  return read($, needsSetup);
}

export async function followOtherSessions($: EngineInterface) {
  const isSettingUp = await refreshSetupState($);
  const isUp = (await $.ui.panes()).some((pane) => pane.id === PANE);
  if (isSettingUp) {
    await showSetupBand($, isUp);
  } else {
    const wantsOpen = (await $.store.get(await paneClosedKey($))) !== true;
    if (wantsOpen && !isUp && (await $.session.surfaces()).length > 0)
      await openPane($);
    if (!wantsOpen && isUp) await $.ui.close({ id: PANE });
  }
  await followCollapsedGroups($);
  await followAutoFinish($);
  const isShown = (await $.ui.panes()).some((pane) => pane.id === PANE);
  await update($, isOpen, () => isShown);
}

export async function poll($: EngineInterface) {
  await followOtherSessions($);
  if (isLeader) await load($);
}

export function readCards($: EngineInterface) {
  return read($, cards);
}

export function isPaneOpen($: EngineInterface) {
  return read($, isOpen);
}

const inboxPathOf = (cliId: string) => `${inboxDir()}/${cliId}.json`;

async function canAnswerFromBoard($: EngineInterface, card: SessionCard) {
  return card.cliId ? $.fs.exists(questionMarkPathOf(card.cliId)) : false;
}

async function removeFile($: EngineInterface, path: string) {
  const removed = await $.process.run(["/bin/rm", "-f", path]);
  if (removed.exitCode !== 0)
    log($, `could not remove ${path}: ${removed.stderr.trim()}`);
}

export function readPending($: EngineInterface) {
  return read($, pending);
}

async function markPending($: EngineInterface, id: string) {
  await update($, composing, () => "");
  await clearDraft($);
  await update($, pending, (current) => ({ ...current, [id]: Date.now() }));
}

function clearPending($: EngineInterface, id: string) {
  return update($, pending, (current) =>
    Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)),
  );
}

export async function markQuestionOpen($: EngineInterface) {
  if (!host.selfCliId) await discoverHost($);
  if (!host.selfCliId) return;
  const path = questionMarkPathOf(host.selfCliId);
  await makeParentDir($, path);
  await $.fs.write(path, String(Date.now()));
}

export async function clearQuestionOpen($: EngineInterface) {
  if (host.selfCliId) await removeFile($, questionMarkPathOf(host.selfCliId));
}

async function deliver($: EngineInterface, card: SessionCard, text: string) {
  if (card.cliId === host.selfCliId) {
    if (answerOpenQuestion(text)) return true;
    await $.prompt.submit({ text, asUser: true });
    return true;
  }
  if (!card.cliId) return false;
  const path = inboxPathOf(card.cliId);
  await $.fs.write(path, JSON.stringify({ text, at: Date.now() }));
  for (let waited = 0; waited < ANSWER_PICKUP_MS; waited += ANSWER_CHECK_MS) {
    await $.clock.sleep(ANSWER_CHECK_MS);
    if (!(await $.fs.exists(path))) return true;
  }
  await removeFile($, path);
  return false;
}

async function sendAction(
  $: EngineInterface,
  card: SessionCard,
  action: SessionAction,
) {
  if (card.isAsking && !(await canAnswerFromBoard($, card))) {
    $.ui.toast(
      `"${card.title}" asked its question before the board could answer it, so it opened for you to answer there`,
    );
    await openSession($, card.id);
    return;
  }
  await markPending($, card.id);
  if (await deliver($, card, action.message)) return;
  if (card.isAsking) {
    await clearPending($, card.id);
    $.ui.toast(`Could not answer "${card.title}", so it opened instead`);
    await openSession($, card.id);
    return;
  }
  const isRelayed = await sendThroughApp($, card, action.message).catch(
    (error: unknown) => {
      log($, `could not relay to "${card.title}": ${String(error)}`);
      return false;
    },
  );
  if (isRelayed) return;
  await clearPending($, card.id);
  $.ui.toast(`Could not reach "${card.title}", so it opened instead`);
  await openSession($, card.id);
}

type Relay = { text: string; at: number };
type Relays = Record<string, Relay[]>;

const RELAY_TTL_MS = 30 * MINUTE_MS;

async function readRelays($: EngineInterface, now: number) {
  const stored = ((await $.store.get(instanceKey(STORE_KEYS.relays))) ??
    {}) as Relays;
  return Object.fromEntries(
    Object.entries(stored)
      .map(([cliId, list]): [string, Relay[]] => [
        cliId,
        list.filter((relay) => now - relay.at < RELAY_TTL_MS),
      ])
      .filter(([, list]) => list.length > 0),
  ) as Relays;
}

async function expectRelay($: EngineInterface, cliId: string, text: string) {
  const now = Date.now();
  const relays = await readRelays($, now);
  await $.store.set(instanceKey(STORE_KEYS.relays), {
    ...relays,
    [cliId]: [...(relays[cliId] ?? []), { text, at: now }],
  });
}

async function markAutoFinishStarted($: EngineInterface) {
  const board = (await readJson($, boardPath())) as {
    cards?: SessionCard[];
  } | null;
  const self = board?.cards?.find((card) => card.cliId === host.selfCliId);
  if (!self) return;
  const nudges = await readNudges($);
  await writeNudge($, self.id, {
    forTurn: self.lastAt,
    count: 0,
    ...nudges[self.id],
    at: Date.now(),
    isDelivered: true,
    hasStarted: true,
  });
}

export async function takeRelayedMessage($: EngineInterface, text: string) {
  if (!host.selfCliId) await discoverHost($);
  if (!host.selfCliId || !(await findInstance($))) return false;
  const now = Date.now();
  const relays = await readRelays($, now);
  const mine = relays[host.selfCliId] ?? [];
  const found = mine.find((relay) => text.includes(relay.text));
  if (!found) return false;
  await $.store.set(instanceKey(STORE_KEYS.relays), {
    ...relays,
    [host.selfCliId]: mine.filter((relay) => relay !== found),
  });
  if (found.text === AUTO_FINISH_ACTION.message) await markAutoFinishStarted($);
  if (answerOpenQuestion(found.text)) return true;
  void $.prompt
    .submit({ text: found.text, asUser: true })
    .catch((error: unknown) =>
      log($, `could not submit a relayed message: ${String(error)}`),
    );
  return true;
}

export async function checkInbox($: EngineInterface) {
  const dir = inboxDir();
  if (!host.selfCliId || !(await $.fs.exists(dir))) return;
  const { mtimeMs } = await $.fs.stat(dir);
  if (mtimeMs === inboxSeenAt) return;
  inboxSeenAt = mtimeMs;
  const path = inboxPathOf(host.selfCliId);
  if (!(await $.fs.exists(path))) return;
  const raw = await $.fs.read(path);
  await removeFile($, path);
  const { text, at } = JSON.parse(raw) as { text?: string; at?: number };
  if (!text || Date.now() - (at ?? 0) > ANSWER_PICKUP_MS) return;
  if (answerOpenQuestion(text)) return;
  await $.prompt.submit({ text, asUser: true });
}

export function readComposing($: EngineInterface) {
  return read($, composing);
}

export async function toggleCompose($: EngineInterface, id: string) {
  await clearDraft($);
  const opened = await update($, composing, (current) =>
    current === id ? "" : id,
  );
  if (opened !== id) return;
  const focused = await $.ui.focus({ requestId: PANE, key: `compose-${id}` });
  if (focused.deny !== undefined)
    log($, `could not focus the message box: ${focused.deny}`);
}

async function clearDraft($: EngineInterface) {
  draftText = "";
  await update($, draftRows, () => 0);
}

export async function readDraft($: EngineInterface) {
  await read($, draftRows);
  return draftText;
}

export async function setDraft($: EngineInterface, text: string, rows: number) {
  draftText = text;
  if ((await read($, draftRows)) !== rows)
    await update($, draftRows, () => rows);
}

export function startAction(
  $: EngineInterface,
  card: SessionCard,
  action: SessionAction,
) {
  void sendAction($, card, action).catch(async (error: unknown) => {
    log($, `could not send to "${card.title}": ${String(error)}`);
    $.ui.toast(`Could not send to "${card.title}"`);
    await clearPending($, card.id);
  });
}

export function sendText($: EngineInterface, card: SessionCard, text: string) {
  const message = text.trim();
  if (message !== "") startAction($, card, { label: message, message });
}

const SETUP_MESSAGE =
  "Start a new session that sets up claudetower with its claudetower:ranking skill.";

export async function startSetup($: EngineInterface) {
  await $.prompt.submit({ text: SETUP_MESSAGE, asUser: true });
}

export async function useDefaultRanking($: EngineInterface) {
  await writeRanking($, {});
  await refreshSetupState($);
  await openPane($);
  await load($);
}

export function readCollapsedGroups($: EngineInterface) {
  return read($, collapsedGroups);
}

export async function toggleGroup($: EngineInterface, id: string) {
  const next = await update($, collapsedGroups, (current) => ({
    ...current,
    [id]: !current[id],
  }));
  await $.store.set(instanceKey(STORE_KEYS.collapsedGroups), next);
}

async function followCollapsedGroups($: EngineInterface) {
  const saved = (await $.store.get(instanceKey(STORE_KEYS.collapsedGroups))) as
    Record<string, boolean> | undefined;
  if (saved) await update($, collapsedGroups, () => saved);
}

const CLICK_LAYER_RETRY_MS = 2 * MINUTE_MS;

export async function areClickLayersHealthy(
  $: EngineInterface,
  isComposing: boolean,
) {
  const isFailing =
    Date.now() - (await read($, clickLayersFailedAt)) <= CLICK_LAYER_RETRY_MS;
  if (isFailing || !isComposing) areClickLayersShown = !isFailing;
  return areClickLayersShown;
}

export async function noteClickLayerFailure(
  $: EngineInterface,
  reason: string,
) {
  log($, `a click layer failed, using buttons for now: ${reason}`);
  await update($, clickLayersFailedAt, () => Date.now());
}
