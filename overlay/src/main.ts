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
  draftSource?: "gsi" | "vision";
  model?: string;
  latestDecision?: PublishedCoachDecision;
  lastError?: string;
  reassessmentReason?: string;
  scheduler?: {
    activeRequest?: { requestId: string };
    pendingRequest?: { reason: string };
  };
}

interface TextDeltaEvent {
  requestId: string;
  delta: string;
}

interface PlanInvalidatedEvent {
  reason: string;
}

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
const threatDetail = requiredElement<HTMLElement>("detail-threat");
const opportunityDetail = requiredElement<HTMLElement>("detail-opportunity");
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
  if (!online && !latestDecision) showWaiting("Coach service offline", "Run npm run app to reconnect.");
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
  setDetail(threatDetail, undefined);
  setDetail(opportunityDetail, undefined);
  setDetail(itemDetail, undefined);
}

function showReassessment(reason: string, active: boolean): void {
  showWaiting("Game state updated", reason);
  mode.textContent = active ? "ANALYZING" : "REASSESSING";
  thinking.hidden = !active;
}

function draftSupportingLine(): string {
  if (!latestDraft) return "Waiting for visible picks and bans.";
  const enemies = latestDraft.picks.filter((entry) => entry.team !== localTeam).map((entry) => entry.hero);
  const allies = latestDraft.picks.filter((entry) => entry.team === localTeam).map((entry) => entry.hero);
  const bans = latestDraft.bans.map((entry) => entry.hero);
  const parts: string[] = [];
  if (enemies.length > 0) parts.push(`VS ${enemies.join(", ")}`);
  if (allies.length > 0) parts.push(`WITH ${allies.join(", ")}`);
  if (bans.length > 0) parts.push(`BANNED ${bans.join(", ")}`);
  return parts.join("  •  ") || "Waiting for the first draft action.";
}

function decisionMode(decision: PublishedCoachDecision): string {
  if (decision.phase === "draft") {
    return latestDraft?.activeTeam === localTeam && latestDraft?.isPick === false ? "HERO BAN" : "HERO PICK";
  }
  switch (decision.decision.decision) {
    case "FIGHT": return "FIGHT NOW";
    case "WARNING": return "WARNING";
    case "OBJECTIVE": return "OBJECTIVE";
    case "NO_CHANGE": return "HOLD PLAN";
    default: return "NEXT MOVE";
  }
}

function displayAction(value: string): string {
  return value.replaceAll("_", " ").replace(/\s+/g, " ").trim();
}

function setDetail(element: HTMLElement, value: string | undefined): void {
  element.hidden = !value;
  element.querySelector("span")!.textContent = value ?? "";
}

function renderDetails(decision: PublishedCoachDecision): void {
  const { threat, opportunity, itemPlan } = decision.decision;
  const deathReview = decision.combatReadiness?.deathReview;
  setDetail(threatDetail, threat ? `${threat.hero}: ${threat.danger}` : undefined);
  opportunityDetail.querySelector("b")!.textContent = deathReview ? "DEATH" : "WINDOW";
  setDetail(
    opportunityDetail,
    deathReview
      ? `${deathReview.cause} Next: ${deathReview.adjustment}`
      : opportunity ? `${opportunity.hero}: ${opportunity.condition}` : undefined,
  );
  setDetail(itemDetail, itemPlan ? `${itemPlan.nextItem}: ${itemPlan.reason}` : undefined);
}

function renderStrategicDecision(decision: PublishedCoachDecision): void {
  activeStreamRequestId = undefined;
  matchActive = true;
  overlay.classList.remove("is-connecting", "is-waiting", "is-stale");
  overlay.dataset.urgency = decision.decision.urgency;
  advice.textContent = decision.decision.speak || displayAction(decision.decision.action);
  action.textContent = decision.phase === "draft" ? draftSupportingLine() : displayAction(decision.decision.action);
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
    showWaiting("Reading the draft screen", "A recommendation appears after visible picks or bans change.");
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
      showWaiting(status.draft ? "Analyzing available heroes" : "Reading the opening state", status.draft ? draftSupportingLine() : "Live match detected • preparing first call.");
      if (status.draft) {
        mode.textContent = "DRAFT";
        priority.querySelector("span")!.textContent = "PICK";
      } else if (status.scheduler?.activeRequest || status.scheduler?.pendingRequest) {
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
  try {
    return JSON.parse(event.data) as T;
  } catch {
    return undefined;
  }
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
    if (notice) {
      latestDecision = undefined;
      decisionReceivedAt = 0;
      showReassessment(notice.reason, true);
    }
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
  const isBan = demo === "ban";
  const isDraft = demo === "draft" || isBan;
  localTeam = 2;
  latestDraft = isDraft ? {
    activeTeam: 2,
    isPick: !isBan,
    remainingSeconds: 18,
    picks: [
      { type: "pick", team: 2, order: 0, hero: "crystal maiden" },
      { type: "pick", team: 3, order: 0, hero: "axe" },
      { type: "pick", team: 3, order: 1, hero: "puck" },
    ],
    bans: [
      { type: "ban", team: 2, order: 0, hero: "lina" },
      { type: "ban", team: 3, order: 0, hero: "slark" },
    ],
  } : undefined;
  hero.textContent = isDraft ? `YOUR ${isBan ? "BAN" : "PICK"} · 18s` : demo === "death" ? "SLARK · DEAD" : "MEEPO · 18:43";
  const urgency = demo === "critical" ? "critical" : demo === "warning" || demo === "death" || isDraft ? "high" : "normal";
  const decision = demo === "critical" ? "FIGHT" : demo === "warning" || demo === "death" ? "WARNING" : "OBJECTIVE";
  const noDetails = isDraft || demo === "null";
  const partialDetails = demo === "partial";
  const demoDecision: PublishedCoachDecision = {
    requestId: `demo:${demo}`,
    matchId: "demo",
    stateVersion: 4823,
    phase: isDraft ? "draft" : "live",
    trigger: { priority: "P1", reason: isDraft ? "Draft recommendation" : "Visual fixture", stateVersion: 4823, events: [] },
    decision: {
      decision,
      action: isDraft ? isBan ? "ban_oracle" : "pick_abaddon" : demo === "critical" ? "spread_clones_wait_echo" : demo === "warning" ? "farm_triangle_then_mid" : demo === "death" ? "wait_respawn_then_farm_with_escape_ready" : "take_roshan_now",
      speak: isDraft ? isBan ? "Ban Oracle to protect your initiation." : "Pick Abaddon. Dispel their control." : demo === "critical" ? "Spread. Dig low clone. Back." : demo === "warning" ? "Stay triangle. Earthshaker missing." : demo === "death" ? "Respawn, then keep Pounce ready before committing." : "Take Roshan before they respawn.",
      horizonSeconds: isDraft ? 18 : 12,
      urgency,
      threat: noDetails ? null : { hero: "Largo", danger: "Catchy Lick can pull and dispel a separated clone" },
      opportunity: noDetails || partialDetails ? null : { hero: "Largo", confidence: "conditional", condition: "alone after Frogstomp is committed" },
      itemPlan: noDetails ? null : { nextItem: "Black King Bar", reason: "prevents follow-up control after the pull" },
    },
    combatReadiness: demo === "death" ? {
      powerState: "trough",
      fightReadiness: "not_ready",
      confidence: "high",
      reasons: ["Slark is dead", "Shadow Dance and Pounce were unavailable"],
      risks: ["Multiple enemies were nearby"],
      engageOnlyIf: "Pounce or Shadow Dance is available as an exit",
      targetPriority: null,
      deathReview: {
        confidence: "possible",
        cause: "Possible overcommit into multiple enemies while escape tools were unavailable.",
        evidence: ["Three enemies were visible nearby", "Shadow Dance and Pounce were on cooldown"],
        adjustment: "Keep Pounce or Shadow Dance ready before staying in melee range.",
      },
    } : undefined,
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
window.addEventListener("beforeunload", () => {
  source?.close();
});
