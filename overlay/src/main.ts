import "./styles.css";
import type { PublishedCoachDecision, RejectedCoachResponse } from "../../src/coach/types.ts";
import type { SemanticDraftState } from "../../src/state/normalize.ts";

interface CoachStatus {
  ready: boolean;
  matchActive: boolean;
  gsiConnected: boolean;
  matchId?: string;
  stateVersion: number;
  gameState?: string;
  hero?: string;
  localTeam?: number;
  draftAvailable: boolean;
  draft?: SemanticDraftState;
  model?: string;
  latestDecision?: PublishedCoachDecision;
  lastError?: string;
  reassessmentReason?: string;
  scheduler?: {
    activeRequest?: { requestId: string };
    pendingRequest?: { reason: string };
  };
}

interface TextDeltaEvent { requestId: string; delta: string }
interface PlanInvalidatedEvent { reason: string }

const coachUrl = "http://127.0.0.1:3456";
const overlay = requiredElement<HTMLElement>("overlay");
const advice = requiredElement<HTMLElement>("advice");
const action = requiredElement<HTMLElement>("action");
const mode = requiredElement<HTMLElement>("mode");
const hero = requiredElement<HTMLElement>("hero");
const connection = requiredElement<HTMLElement>("connection");
const priority = requiredElement<HTMLElement>("priority");
const horizon = requiredElement<HTMLElement>("horizon");
const timelineFill = requiredElement<HTMLElement>("timeline-fill");
const thinking = requiredElement<HTMLElement>("thinking");
const reasonDetail = requiredElement<HTMLElement>("detail-reason");
const cancelDetail = requiredElement<HTMLElement>("detail-cancel");
const mapDetail = requiredElement<HTMLElement>("detail-map");
const itemDetail = requiredElement<HTMLElement>("detail-item");

let source: EventSource | undefined;
let latestDecision: PublishedCoachDecision | undefined;
let decisionReceivedAt = 0;
let activeStreamRequestId: string | undefined;
let matchActive = false;
let online = false;
let latestDraft: SemanticDraftState | undefined;
let localTeam: number | undefined;

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing overlay element #${id}`);
  return element as T;
}

function setOnline(nextOnline: boolean): void {
  online = nextOnline;
  connection.classList.toggle("is-online", online);
  connection.querySelector("b")!.textContent = online ? "LINKED" : "OFFLINE";
  if (!online && !latestDecision) showWaiting("Coach service offline", "Restart Dota AI Coach to reconnect.");
}

function setDetail(element: HTMLElement, value: string | undefined): void {
  element.hidden = !value;
  element.querySelector("span")!.textContent = value ?? "";
}

function clearDetails(): void {
  setDetail(reasonDetail, undefined);
  setDetail(cancelDetail, undefined);
  setDetail(mapDetail, undefined);
  setDetail(itemDetail, undefined);
}

function showWaiting(title: string, detail: string): void {
  overlay.classList.remove("is-connecting", "is-stale");
  overlay.classList.add("is-waiting");
  overlay.dataset.urgency = "low";
  advice.textContent = title;
  action.textContent = detail;
  mode.textContent = matchActive ? "SYNCING" : "STANDBY";
  priority.querySelector("span")!.textContent = "STANDBY";
  horizon.textContent = "—";
  timelineFill.style.width = "0%";
  thinking.hidden = true;
  clearDetails();
}

function showReassessment(reason: string, active: boolean): void {
  showWaiting("Map changed — reassessing", reason);
  mode.textContent = active ? "ANALYZING" : "REASSESSING";
  thinking.hidden = !active;
}

function draftSupportingLine(): string {
  if (!latestDraft) return "WAITING FOR VISIBLE PICKS AND BANS";
  const enemies = latestDraft.picks.filter((entry) => entry.team !== localTeam).map((entry) => entry.hero);
  const allies = latestDraft.picks.filter((entry) => entry.team === localTeam).map((entry) => entry.hero);
  const parts: string[] = [];
  if (enemies.length) parts.push(`VS ${enemies.join(", ")}`);
  if (allies.length) parts.push(`WITH ${allies.join(", ")}`);
  return parts.join("  •  ") || "WAITING FOR FIRST DRAFT ACTION";
}

function decisionMode(decision: PublishedCoachDecision): string {
  if (decision.phase === "draft") return latestDraft?.isPick === false ? "HERO BAN" : "HERO PICK";
  switch (decision.decision.decision) {
    case "FIGHT": return "JOIN WINDOW";
    case "WARNING": return "MAP WARNING";
    case "OBJECTIVE": return "CONVERT";
    case "NO_CHANGE": return "PLAN HOLDS";
    default: return "NEXT MOVE";
  }
}

function displayAction(value: string): string {
  return value.replaceAll("_", " ").replace(/\s+/g, " ").trim();
}

function laneMapSummary(decision: PublishedCoachDecision): string | undefined {
  const lanePlan = decision.decision.lanePlan;
  if (!lanePlan) return undefined;
  const counts = (["top", "mid", "bottom"] as const).map((lane) => {
    const allies = lanePlan.team.filter((entry) => entry.lane === lane).length;
    const visible = lanePlan.opponents.filter((entry) => entry.lane === lane && entry.visibility === "visible").length;
    const missing = lanePlan.opponents.filter((entry) => entry.lane === lane && entry.visibility === "missing").length;
    return `${lane.toUpperCase()} ${allies}A/${visible}E${missing ? `/${missing}?` : ""}`;
  });
  return counts.join("  ·  ");
}

function renderDetails(decision: PublishedCoachDecision): void {
  const plan = decision.decision;
  setDetail(reasonDetail, plan.reason);
  setDetail(cancelDetail, plan.cancelWhen.length ? plan.cancelWhen.join("  •  ") : undefined);
  setDetail(mapDetail, laneMapSummary(decision));
  setDetail(itemDetail, plan.itemPlan ? `${plan.itemPlan.nextItem} — ${plan.itemPlan.timing}` : undefined);
}

function renderStrategicDecision(decision: PublishedCoachDecision): void {
  activeStreamRequestId = undefined;
  matchActive = true;
  overlay.classList.remove("is-connecting", "is-waiting", "is-stale");
  overlay.dataset.urgency = decision.decision.urgency;
  advice.textContent = decision.decision.speak || displayAction(decision.decision.action);
  if (decision.phase === "draft") {
    action.textContent = draftSupportingLine();
  } else {
    const job = decision.decision.macroJob?.label.replaceAll("_", " ").toUpperCase();
    const lane = decision.decision.lanePlan;
    action.textContent = [job, lane ? `${lane.currentLane} → ${lane.recommendedLane}`.toUpperCase() : undefined]
      .filter(Boolean)
      .join("  •  ") || "EVIDENCE-BACKED MACRO PLAN";
  }
  mode.textContent = decisionMode(decision);
  priority.querySelector("span")!.textContent = decision.trigger.priority;
  thinking.hidden = true;
  renderDetails(decision);
  updateHorizon();
}

function renderDecision(decision: PublishedCoachDecision): void {
  latestDecision = decision;
  decisionReceivedAt = Date.now();
  renderStrategicDecision(decision);
}

function updateHorizon(): void {
  if (!latestDecision || decisionReceivedAt === 0) return;
  const durationMs = latestDecision.decision.horizonSeconds * 1_000;
  const elapsedMs = Date.now() - decisionReceivedAt;
  const remainingSeconds = Math.max(0, Math.ceil((durationMs - elapsedMs) / 1_000));
  const progress = Math.max(0, Math.min(100, 100 - elapsedMs / durationMs * 100));
  timelineFill.style.width = `${progress}%`;
  horizon.textContent = remainingSeconds > 0 ? `${remainingSeconds}s` : "0s";
  overlay.classList.toggle("is-stale", remainingSeconds === 0);
  if (remainingSeconds === 0 && !activeStreamRequestId) mode.textContent = "REASSESSING";
}

function applyStatus(status: CoachStatus): void {
  setOnline(status.ready);
  matchActive = status.matchActive;
  latestDraft = status.draft;
  localTeam = status.localTeam;
  const inHeroSelection = status.gameState === "DOTA_GAMERULES_STATE_HERO_SELECTION";
  hero.textContent = status.draft
    ? `YOUR PICK${status.draft.remainingSeconds === undefined ? "" : ` · ${status.draft.remainingSeconds}s`}`
    : status.hero === "unselected" ? "" : status.hero ?? "";

  if (status.lastError) {
    showWaiting("Coach needs attention", status.lastError);
    return;
  }
  if (inHeroSelection && !status.draftAvailable) {
    latestDecision = undefined;
    decisionReceivedAt = 0;
    showWaiting("Reading the draft", "A recommendation appears when a visible pick or ban changes.");
    mode.textContent = "DRAFT VISION";
    hero.textContent = "HERO SELECT";
    return;
  }
  if (!status.matchActive) {
    latestDecision = undefined;
    decisionReceivedAt = 0;
    showWaiting("Waiting for your match", "The coach activates during hero selection.");
    return;
  }
  if (status.latestDecision && status.latestDecision.requestId !== latestDecision?.requestId) {
    renderDecision(status.latestDecision);
    return;
  }
  if (latestDecision?.phase === "draft") action.textContent = draftSupportingLine();
  if (!latestDecision) {
    if (status.reassessmentReason) {
      showReassessment(status.reassessmentReason, Boolean(status.scheduler?.activeRequest || status.scheduler?.pendingRequest));
    } else {
      showWaiting(
        status.draft ? "Analyzing the draft" : "Watching for a useful macro change",
        status.draft ? draftSupportingLine() : "Silence means the current map assignment has no proven upgrade.",
      );
      if (status.draft) mode.textContent = "DRAFT";
      else if (status.scheduler?.activeRequest || status.scheduler?.pendingRequest) {
        mode.textContent = "ANALYZING";
        thinking.hidden = false;
      }
    }
  }
}

function handleTextDelta(event: TextDeltaEvent): void {
  if (activeStreamRequestId === event.requestId) return;
  activeStreamRequestId = event.requestId;
  thinking.hidden = false;
  mode.textContent = "ANALYZING";
  overlay.classList.remove("is-waiting");
}

function handleRejected(response: RejectedCoachResponse): void {
  if (response.requestId !== activeStreamRequestId) return;
  activeStreamRequestId = undefined;
  thinking.hidden = true;
  mode.textContent = response.reason === "stale" || response.reason === "aborted" ? "STATE CHANGED" : "RETRYING";
}

function parseEvent<T>(event: Event): T | undefined {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return undefined;
  try { return JSON.parse(event.data) as T; } catch { return undefined; }
}

function connect(): void {
  source?.close();
  source = new EventSource(`${coachUrl}/events`);
  source.addEventListener("open", () => setOnline(true));
  source.addEventListener("error", () => setOnline(false));
  source.addEventListener("status", (event) => {
    const status = parseEvent<CoachStatus>(event);
    if (status) applyStatus(status);
  });
  source.addEventListener("text_delta", (event) => {
    const delta = parseEvent<TextDeltaEvent>(event);
    if (delta) handleTextDelta(delta);
  });
  source.addEventListener("decision", (event) => {
    const decision = parseEvent<PublishedCoachDecision>(event);
    if (decision) renderDecision(decision);
  });
  source.addEventListener("rejected", (event) => {
    const response = parseEvent<RejectedCoachResponse>(event);
    if (response) handleRejected(response);
  });
  source.addEventListener("plan_invalidated", (event) => {
    const notice = parseEvent<PlanInvalidatedEvent>(event);
    if (!notice) return;
    latestDecision = undefined;
    decisionReceivedAt = 0;
    showReassessment(notice.reason, true);
  });
}

async function refreshStatus(): Promise<void> {
  try {
    const response = await fetch(`${coachUrl}/status`, { cache: "no-store" });
    if (!response.ok) throw new Error(`Status ${response.status}`);
    applyStatus(await response.json() as CoachStatus);
  } catch {
    setOnline(false);
  }
}

function installDemo(): boolean {
  const demo = new URLSearchParams(location.search).get("demo");
  if (!demo) return false;
  setOnline(true);
  localTeam = 2;
  hero.textContent = "SLARK · 24:18";
  const demoDecision: PublishedCoachDecision = {
    requestId: `demo:${demo}`,
    matchId: "demo",
    stateVersion: 4823,
    phase: "live",
    trigger: { priority: "P1", reason: "Cross-map enemy commitment", stateVersion: 4823, events: [] },
    decision: {
      decision: demo === "warning" ? "WARNING" : "OBJECTIVE",
      action: "Push bottom into the tier-two tower instead of joining top.",
      speak: "Trade bottom pressure; three enemies are showing top.",
      reason: "Axe, Puck, and Dazzle are visible top while bottom has no defender.",
      cancelWhen: ["Axe disappears", "an enemy arrives bottom", "the creep wave is lost"],
      horizonSeconds: 42,
      urgency: demo === "warning" ? "high" : "normal",
      threat: { hero: "Spirit Breaker", danger: "Missing from mid; live destination is unknown." },
      opportunity: null,
      itemPlan: { nextItem: "Black King Bar", reason: "Allows the next committed fight into layered control.", timing: "Finish before the next grouped objective fight." },
      macroJob: { label: "farming_core", rationale: "Patch Carry role with the highest farm priority.", farmPriority: "high" },
      lanePlan: {
        currentLane: "bottom",
        recommendedLane: "bottom",
        position: { x: 2_200, y: -5_800 },
        reason: "Three enemies are visible top and bottom remains pressureable.",
        team: [
          { hero: "slark", lane: "bottom", position: { x: 2_200, y: -5_800 } },
          { hero: "axe", lane: "top", position: { x: -4_200, y: 5_400 } },
          { hero: "crystal maiden", lane: "top", position: { x: -3_700, y: 5_000 } },
        ],
        opponents: [
          { hero: "puck", lane: "top", visibility: "visible", position: { x: -3_200, y: 5_300 } },
          { hero: "dazzle", lane: "top", visibility: "visible", position: { x: -3_500, y: 5_700 } },
          { hero: "spirit breaker", lane: "mid", visibility: "missing", position: { x: 200, y: 100 } },
        ],
      },
    },
    model: "visual/demo",
    startedAtMs: 0,
    completedAtMs: 0,
  };
  renderDecision(demoDecision);
  return true;
}

if (!installDemo()) {
  connect();
  void refreshStatus();
  setInterval(() => void refreshStatus(), 2_500);
}
setInterval(updateHorizon, 200);
window.addEventListener("beforeunload", () => source?.close());
