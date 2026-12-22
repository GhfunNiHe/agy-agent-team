import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { memberCapability } from "../src/external/member-capabilities.js";
import { ExternalRuntime, type MemberSnapshot } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";
import { applyLiveMemberCapabilities } from "../src/tools/ui-tools.js";
import type { UiNode, UiSnapshot } from "../src/ui/contract.js";
import { DraftStash, boardDraftKey, hasUnsentDraft } from "../ui/draft-stash.js";

// P2-08: the real Sidecar host bridge (bundled from host-transport.ts) plus the
// member view it drives, so a hostless top-level window is exercised end to end.
interface RelayBridge {
  sendHostPrompt(text: string): Promise<boolean>;
  openDeepLink?(uri: string): Promise<boolean> | boolean | void;
  memberStandaloneUrl?(boardId: string, memberId: string, workspaceRoot?: string): string;
}
type HostTransportFactory = (options?: { baseUrl?: string; fetchImpl?: typeof fetch }) => RelayBridge;
let createHostTransport: HostTransportFactory | null = null;
interface FakeHostWindow {
  parent?: FakeHostWindow;
  top?: FakeHostWindow;
  postMessage?: (message: unknown, targetOrigin?: string) => void;
  location?: { origin: string; protocol: string; hostname: string; search: string };
  document?: { querySelector?: (selector: string) => unknown };
  sidecar?: Record<string, unknown>;
}

// Browser bundle in an isolated document. Count detachments as well as references:
// moving the same sprite to a freshly built parent still restarts CSS playback.
type ControlEvent = {
  button: number; pointerId: number; isPrimary: boolean; key: string; code: string; repeat: boolean; detail: number;
  preventDefault(): void;
};

class Control {
  parentElement: Control | null = null;
  children: Control[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly events = new Map<string, (event: ControlEvent) => void>();
  readonly style = { setProperty: vi.fn() };
  className = "";
  id = "";
  disabled = false;
  hidden = false;
  value = "";
  rows = 0;
  max = 0;
  removals = 0;
  private text = "";
  constructor(readonly tag = "div") {}
  get childElementCount() { return this.children.length; }
  get textContent(): string { return this.text + this.children.map(c => c.textContent).join(""); }
  set textContent(text: string) { this.text = text; }
  readonly classList = {
    add: (name: string) => { this.className += " " + name; },
    toggle: (name: string, on: boolean) => {
      this.className = this.className.split(" ").filter(c => c !== name).join(" ");
      if (on) this.classList.add(name);
    },
  };
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  hasAttribute(key: string) { return this.attributes.has(key); }
  toggleAttribute() {}
  remove() {
    if (!this.parentElement) return;
    this.removals++;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  append(...nodes: Control[]) {
    for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); }
  }
  insertBefore(child: Control, before: Control) {
    child.remove(); child.parentElement = this; this.children.splice(this.children.indexOf(before), 0, child);
  }
  replaceChildren(...nodes: Control[]) {
    for (const node of this.children) node.remove();
    this.append(...nodes);
  }
  contains(other: Control): boolean { return this === other || this.children.some(c => c.contains(other)); }
  matches(selector: string) {
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
    if (selector === "[data-member-action]") return Boolean(this.dataset.memberAction);
    return selector.split("[")[0] === this.tag;
  }
  querySelectorAll(selector: string): Control[] {
    return this.children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  get(selector: string) {
    const node = this.querySelector(selector);
    if (!node) throw new Error("Missing " + selector);
    return node;
  }
  addEventListener(name: string, fn: (event: ControlEvent) => void) { this.events.set(name, fn); }
  fire(name: string) { this.fireInput(name); }
  fireInput(name: string, optional = false, detail = 1, key = " ") {
    const event = { button: 0, pointerId: 1, isPrimary: true, key, code: key === " " ? "Space" : key, repeat: false, detail, preventDefault: vi.fn() };
    if (optional) this.events.get(name)?.(event);
    else this.events.get(name)!(event);
    return event;
  }
  focus() { doc.activeElement = this; }
}

const doc = {
  hidden: false, activeElement: null as Control | null,
  createElement: (tag: string) => new Control(tag),
  createElementNS: (_ns: string, tag: string) => new Control(tag),
  createTextNode: (text: string) => Object.assign(new Control("text"), { textContent: text }),
  createDocumentFragment: () => new Control("fragment"),
};
let bundle: Script;
let readSnapshot: (value: unknown) => UiSnapshot | null;
beforeAll(async () => {
  const result = await build({
    entryPoints: [resolve(import.meta.dirname, "../ui/member-view.ts")], bundle: true, write: false,
    platform: "browser", format: "iife", globalName: "member",
  });
  bundle = new Script(result.outputFiles[0]!.text + "\nmember.createMemberView;");
  const reader = await build({
    entryPoints: [resolve(import.meta.dirname, "../ui/snapshot-reader.ts")],
    platform: "browser", target: "es2022", bundle: true, globalName: "Reader", format: "iife", write: false,
  });
  readSnapshot = new Script(reader.outputFiles[0]!.text + "\nReader.readSnapshot;").runInNewContext();
  const transport = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: 'export { createSidecarHttpTransport } from "./host-transport.ts";',
      loader: "ts",
    },
    platform: "node", target: "node22", format: "cjs", bundle: true, write: false,
  });
  const code = transport.outputFiles[0]?.text;
  if (code === undefined) throw new Error("the host-transport bundle is empty");
  const holder: { exports: Record<string, unknown> } = { exports: {} };
  const load = new Script("(function (module, exports, require) {\n" + code + "\n})").runInThisContext() as
    (module: typeof holder, exports: Record<string, unknown>, require: NodeJS.Require) => void;
  load(holder, holder.exports, createRequire(import.meta.url));
  const factory = holder.exports.createSidecarHttpTransport;
  if (typeof factory !== "function") throw new Error("the host-transport bundle has no createSidecarHttpTransport");
  createHostTransport = factory as HostTransportFactory;
});

function mount(kind: UiNode["kind"] = "external", bridge: RelayBridge | null = null, app?: Pick<App, "sendMessage" | "getHostCapabilities">, portraitSrc?: string) {
  doc.activeElement = null; doc.hidden = false;
  const create = bundle.runInNewContext({ document: doc, HTMLElement: Control, AbortController, Image: class { async decode() {} }, window: { setTimeout: vi.fn(), clearTimeout: vi.fn() } }) as
    (context: unknown, actions: unknown) => { renderMemberView(): void; closeMember(): void };
  const head = new Control(), body = new Control(), actions = new Control(), mini = new Control();
  const back = new Control("button");
  head.id = "member-head";
  mini.id = "member-mini";
  head.append(back, mini);
  const elements = {
    memberBack: back, memberMini: mini, memberBody: body, memberActions: actions, memberTabs: [],
    memberShell: new Control(), viewMember: new Control(), memberTabsGroup: new Control(), memberOpen: new Control(),
    memberStatus: new Control(), memberName: new Control(), memberModel: new Control(), memberStatusLabel: new Control(),
  };
  elements.viewMember.append(head, body, actions);
  const node: UiNode = {
    id: "worker", avatar_key: "test", label: "Worker", kind, state: "thinking", task_ids: ["old", "live"], logs: [],
    can_message: true, can_switch_model: true, model_alias: "model-1", turns_used: 0, max_turns: 30,
    usage: { input_tokens: 120, output_tokens: 6 }, cost_usd: 1.5,
  };
  const state = {
    surface: "member", standaloneMember: null as { memberId: string } | null, statusKind: "none", memberTab: "overview", sidecarBridge: bridge, sessionGeneration: 1,
    readingExpanded: false, selectedNodeId: node.id, boardId: "test", token: "token", snapshot: { runtime_connected: false },
    workspaceRoot: "", availableModelAliases: [{ alias: "model-1" }, { alias: "model-2" }], drafts: {}, draftVersions: {},
    relayDrafts: {} as Record<string, string>, relayDraftVersions: {} as Record<string, number>, avatarPlane: { activePackId: "pack" }, relaySending: false, sending: false,
  };
  const sendMessage = vi.fn<() => Promise<unknown>>();
  const showToast = vi.fn();
  const runPoll = vi.fn();
  const callServerTool = vi.fn<(tool: string, params: Record<string, unknown>, options?: { signal: AbortSignal }) => Promise<unknown>>()
    .mockResolvedValue({ structuredContent: { entries: [] } });
  const findNode = vi.fn<() => UiNode | null>(() => node);
  const view = create({
    elements, state, callServerTool, app: app ?? { sendMessage, getHostCapabilities: () => ({ message: { text: {} } }) }, showToast, findNode,
    findTask: (id: string) => ({ id, subject: id, status: id === "live" ? "in_progress" : "completed" }),
    avatarFor: () => ({ key: node.avatar_key, asset: {
      displayMode: "sprite", src: "base", portraitSrc, sprites: { thinking: { src: "strip", frames: 4, fps: 8 } },
    } }),
  }, { runPoll, setReadingExpanded(value: boolean) { state.readingExpanded = value; view.renderMemberView(); } });
  return { view, state, node, head, actions, body, mini, sendMessage, callServerTool, showToast, findNode, elements, runPoll };
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { resolve, reject, promise };
}

function preview(text: string) {
  return { structuredContent: { entries: [{ index: 1, role: "assistant", blocks: [{ kind: "text", text }] }] } };
}

describe("member reading modes", () => {
  describe.each(["continue", "switch-model", "kill"])("late %s result", action => {
    it.each(["reconnected", "replaced"])("ignores success and rejection once %s", async change => {
      for (const reject of [false, true]) {
        const { view, state, node, actions, body, callServerTool, showToast, runPoll } = mount();
        doc.hidden = true;
        node.can_continue = node.can_kill = state.snapshot.runtime_connected = true;
        node.created_at = "2026-01-01T00:00:00Z";
        view.renderMemberView();
        const click = () => actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === action)!.fire("click");
        if (action === "kill") click();
        if (action === "switch-model") actions.get("select").value = "model-2";
        const pending = deferred();
        callServerTool.mockReturnValueOnce(pending.promise);
        click();
        expect(callServerTool.mock.calls.at(-1)?.[1]).toMatchObject(action === "switch-model" ? { model_alias: "model-2" } : { action });
        if (change === "reconnected") {
          // A → B → A: the same token and member identity, but a new send owns the lock.
          state.sessionGeneration += 2;
          state.sending = true;
        } else node.created_at = "2026-01-02T00:00:00Z";
        view.renderMemberView();
        const chip = body.get(".task-chip");
        pending.resolve(reject ? Promise.reject(new Error("offline")) : {});
        await setImmediate();
        expect(state.sending).toBe(change === "reconnected");
        expect(showToast).not.toHaveBeenCalled();
        expect(runPoll).not.toHaveBeenCalled();
        expect(body.get(".task-chip") === chip).toBe(true);
      }
    });
  });

  it("clears an absent standalone member and rejects late transcript replies before a replacement appears", async () => {
    const { view, node, state, body, mini, head, elements, callServerTool, findNode } = mount();
    state.standaloneMember = { memberId: node.id };
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    view.renderMemberView();
    const previous = body.get(".tr");
    const meta = head.get("#member-head-meta");
    expect(meta.hidden).toBe(false);
    const signal = callServerTool.mock.calls[0]?.[2]?.signal;
    findNode.mockReturnValue(null);
    view.renderMemberView();
    expect(signal?.aborted).toBe(true);
    expect(body.childElementCount).toBe(0);
    expect(mini.childElementCount).toBe(0);
    expect(meta).toMatchObject({ hidden: true, childElementCount: 0 });
    expect(elements.memberModel.textContent).toBe("等待成员数据…");
    expect(elements.memberStatus.hidden).toBe(true);
    findNode.mockReturnValue(node);
    view.renderMemberView();
    expect(body.get(".tr")).not.toBe(previous);
    expect(meta.hidden).toBe(false);
    expect(elements.memberStatus.hidden).toBe(false);
    pending.resolve(preview("old reply"));
    await setImmediate();
    expect(body.textContent).not.toContain("old reply");
  });

  it("keeps another member’s draft on the same board when an incarnation is replaced", () => {
    const { view, node, state, actions } = mount();
    state.snapshot.runtime_connected = true;
    node.created_at = "2026-01-01T01:00:00Z";
    view.renderMemberView();
    const a = actions.get("textarea"); a.value = "first draft"; a.fire("input");
    node.id = state.selectedNodeId = "worker-2";
    view.renderMemberView();
    const b = actions.get("textarea"); b.value = "second draft"; b.fire("input");
    node.created_at = "2026-01-01T02:00:00Z";
    view.renderMemberView();
    expect(actions.get("textarea").value).toBe("");
    expect(Object.values(state.drafts)).toEqual(["first draft"]);
  });

  it("matches recovery tones to their banner styles without changing the compose action", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../ui/styles.css"), "utf8");
    const { view, node, body } = mount();
    for (const state of ["blocked", "error"] as const) {
      node.state = state;
      view.renderMemberView();
      const banner = body.get(".member-recovery-banner");
      const tone = banner.dataset.tone;
      expect(tone).toBe(state === "blocked" ? "warn" : "error");
      expect(banner.get(".member-recovery-title").textContent).toBe(state === "blocked" ? "该成员当前受阻，需要介入" : "该成员已异常中止");
      expect(banner.get("button").dataset.metricKey).toBe("compose");
      const rule = `.member-recovery-banner[data-tone="${tone}"]`;
      if (state === "blocked") {
        expect(css).toContain(rule);
        expect(css.split(rule)[1]?.split("}")[0]).toContain("var(--amber)");
        const forced = css.split("@media (forced-colors: active)").slice(1).find(block => block.split("}")[0]?.includes(rule));
        expect(forced?.split("}")[0]).toMatch(/border-style:\s*dashed/);
      } else {
        expect(css.split(".member-recovery-banner {")[1]?.split("}")[0]).toContain("var(--red)");
      }
    }
  });

  it("restores the same task and recovery controls after polls and layout changes", () => {
    const { view, node, body, state } = mount();
    node.state = "blocked";
    view.renderMemberView();
    body.get(".task-chip").focus();
    state.readingExpanded = true;
    view.renderMemberView();
    expect(doc.activeElement === body.querySelectorAll(".task-chip")[1]).toBe(true);
    body.get(".member-recovery-actions").querySelectorAll("button")[2]!.focus();
    node.task_ids.reverse();
    view.renderMemberView();
    expect(doc.activeElement === body.get(".member-recovery-actions").querySelectorAll("button")[1]).toBe(true);
    body.get(".member-recovery-actions").get("button").focus();
    state.readingExpanded = false;
    view.renderMemberView();
    expect(doc.activeElement === body.get(".member-recovery-actions").get("button")).toBe(true);
  });

  it.each(["external", "native"] as const)("restores a %s draft only for the original board member", kind => {
    const { view, state, actions, node } = mount(kind);
    state.snapshot.runtime_connected = true;
    node.created_at = "2026-01-01T01:00:00Z";
    view.renderMemberView();
    const input = actions.get("textarea");
    input.value = "old draft"; input.fire("input");
    const stash = new DraftStash();
    expect(stash.stow("board", state)).toBe(true);
    view.closeMember();
    state.sessionGeneration++;
    expect(stash.restore("board", state)).toBe(true);
    view.renderMemberView();
    expect(actions.get("textarea").value).toBe("old draft");
    node.created_at = "2026-01-01T02:00:00Z";
    view.renderMemberView();
    expect(actions.get("textarea").value).toBe("");
    expect(hasUnsentDraft(state)).toBe(false);
  });

  it.each([
    ["external", true], ["external", false], ["native", true], ["native", false],
  ] as const)("ignores late %s send completion (failed: %s) after member replacement", async (kind, failed) => {
    const { view, state, node, actions, showToast, sendMessage, callServerTool } = mount(kind);
    state.snapshot.runtime_connected = true;
    node.created_at = "2026-01-01T01:00:00Z";
    view.renderMemberView();
    const pending = deferred();
    if (kind === "native") sendMessage.mockReturnValueOnce(pending.promise);
    else callServerTool.mockReturnValueOnce(pending.promise);
    const input = actions.get("textarea");
    input.value = "sent"; input.fire("input");
    const action = kind === "native" ? "relay" : "send";
    const button = () => actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === action)!;
    button().fire("click");
    node.created_at = "2026-01-01T02:00:00Z";
    view.renderMemberView();
    const replacement = actions.get("textarea");
    expect(replacement.value).toBe("");
    if (!failed) { replacement.value = "unsent"; replacement.fire("input"); }
    pending.resolve(failed ? Promise.reject(new Error("offline")) : {});
    await setImmediate();
    expect(replacement.value).toBe(failed ? "" : "unsent");
    expect(button().disabled).toBe(false);
    expect(showToast).not.toHaveBeenCalled();
    view.closeMember(); view.renderMemberView();
    expect(actions.get("textarea").value).toBe(failed ? "" : "unsent");
  });

  it.each(["structured", "text-only"])("shows one active task, bounded Markdown preview and paged log (%s)", async format => {
    const { node, view, callServerTool, body, head } = mount();
    const response = (text: string) => {
      const reply = preview(text);
      return format === "structured" ? reply : { content: [{ type: "text", text: JSON.stringify(reply.structuredContent) }] };
    };
    callServerTool.mockResolvedValueOnce(response("**完成**")).mockResolvedValueOnce(response("Expanded transcript fixture"));
    view.renderMemberView();
    await setImmediate();
    expect(callServerTool.mock.calls[0]?.slice(0, 2)).toEqual(["team_ui_member_transcript", {
      view_token: "token", member_id: node.id, tail: true, limit: 6,
    }]);
    expect(body.querySelector(".tr")).toBeNull();
    expect(body.get(".member-preview").get("strong").textContent).toBe("完成");
    expect(body.querySelectorAll(".task-chip").map(c => c.get(".chip-id").textContent)).toEqual(["live"]);
    expect(head.get(".member-turn-progress")).toMatchObject({ max: 30, value: 0 });
    expect(body.textContent).toContain("126 tok · $1.50");
    const toggle = head.get(".reading-toggle");
    expect(toggle.attributes.get("aria-expanded")).toBe("false");
    body.get(".member-preview-open").fire("click");
    expect(toggle.attributes.get("aria-expanded")).toBe("true");
    expect(body.get(".tr").dataset.tab).toBe("conversation");
    expect(body.querySelectorAll(".task-chip")).toHaveLength(2);
    expect(body.get(".member-preview").hidden).toBe(true);
    expect(Number(callServerTool.mock.calls.at(-1)?.[1].limit)).toBeGreaterThan(6);
    await setImmediate();
    expect(body.get(".tr").textContent).toContain("Expanded transcript fixture");
    toggle.fire("click");
    expect(body.querySelector(".tr")).toBeNull();
    expect(body.get(".member-preview").hidden).toBe(false);
    delete node.max_turns;
    view.renderMemberView();
    expect(head.querySelector(".member-turn-progress")).toBeNull();
  });

  it("explains a fixed Leader grant at the cumulative cap without hiding the manual grant", async () => {
    const { node, state, view, body, head, actions, callServerTool } = mount();
    Object.assign(state.snapshot, { runtime_connected: true, continue_turn_increment: 9 });
    Object.assign(node, {
      state: "blocked", can_message: false, can_continue: true, block_reason: "budget_limit_reached",
      budget_exhausted: ["turns"], turns_used: 20, max_turns: 20, turn_count: 25,
      continue_turn_increment: 3, auto_continue_count: 1, max_auto_continues: 2,
      auto_continue_max_total_turns: 26, allow_leader_auto_continue: true,
    });
    view.renderMemberView();
    expect(head.get(".member-turn-progress")).toMatchObject({ max: 20, value: 20 });
    const text = body.textContent + " " + actions.textContent;
    expect(head.textContent).toContain("累计已用 25 轮");
    expect(text).toContain("26");
    expect(text).toContain("Leader");
    expect(text).toMatch(/(?:固定|默认)[^。；0-9]{0,24}[+＋]?3[ ]*轮/u);
    expect(text).toMatch(/超出|超过|不能|不可/u);
    expect(text).toContain("25 + 3 = 28，超过累计上限 26 轮");

    const grant = actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === "continue");
    expect(grant?.disabled).toBe(false);
    grant!.fire("click");
    await setImmediate();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_member_action", expect.objectContaining({
      action: "continue", extra_turns: 3,
    }));
  });

  it("does not present a partly spent window as actual remaining Leader continuations", () => {
    const { node, state, view, body, head, actions } = mount();
    state.snapshot.runtime_connected = true;
    Object.assign(node, {
      turns_used: 16, max_turns: 20, turn_count: 21, continue_turn_increment: 3,
      auto_continue_count: 0, max_auto_continues: 2, auto_continue_max_total_turns: 26,
      allow_leader_auto_continue: true,
    });
    view.renderMemberView();
    const text = body.textContent + " " + actions.textContent;
    expect(head.textContent).toContain("累计已用 21 轮");
    // 21 + 3 当前未越线；如果用满当前窗口，25 + 3 则会越线。
    expect(text).toMatch(/(?:未耗尽|未用完|用满当前|用尽当前|假设)/u);
    expect(text).toMatch(/21 [+] 3 = 24，未超过累计上限 26/u);
    expect(text).toMatch(/若用满，25 [+] 3 = 28，超过累计上限 26/u);
    expect(text).not.toMatch(/(?:剩余|还剩|还能|还可)[ ]*[012][ ]*次/u);
    expect(actions.querySelectorAll("[data-member-action]").some(c => c.dataset.memberAction === "continue")).toBe(false);
  });

  it.each([
    { evidence: "lifetime turns below the window usage", total: 0, increment: 30, cap: 120 },
    { evidence: "legacy increment immediately above the policy maximum", total: 200, increment: 501, cap: 1_000 },
    { evidence: "legacy increment at the wire maximum", total: 200, increment: 1_000, cap: 1_500 },
  ])("does not estimate Leader capacity from $evidence or change the manual action", async ({ total, increment, cap }) => {
    const { node, state, view, body, head, actions, callServerTool } = mount();
    Object.assign(state.snapshot, { runtime_connected: true, continue_turn_increment: 5 });
    Object.assign(node, {
      state: "blocked", can_message: false, can_continue: true, block_reason: "budget_limit_reached",
      budget_exhausted: ["turns"], turns_used: 200, max_turns: 200, turn_count: total, continue_turn_increment: increment,
      auto_continue_count: 0, max_auto_continues: 2, auto_continue_max_total_turns: cap, allow_leader_auto_continue: true,
    });
    view.renderMemberView();
    expect(head.get(".member-turn-progress")).toMatchObject({ max: 200, value: 200 });
    expect(body.textContent).not.toContain(`${total} + ${increment}`);
    expect(body.textContent).not.toContain(`固定 +${increment}`);
    expect(body.textContent).not.toContain("未超过累计上限");
    expect(body.textContent).toMatch(/证据[^。；]*(?:不完整|不一致|不可信|不足|无效)|不估算/u);

    const grant = actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === "continue");
    expect(grant?.disabled).toBe(false);
    grant!.fire("click");
    await setImmediate();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_member_action", expect.objectContaining({
      action: "continue", extra_turns: increment,
    }));
  });

  it("shows the 250-turn lifetime cap counterexample and does not reuse it for a legacy replacement", async () => {
    const { node, state, view, body, head, actions, findNode, callServerTool } = mount();
    Object.assign(state.snapshot, { runtime_connected: true, continue_turn_increment: 5 });
    const legacy: UiNode = { ...node, turns_used: 0, max_turns: 200, created_at: "2026-01-02T00:00:00Z" };
    Object.assign(node, {
      created_at: "2026-01-01T00:00:00Z", state: "blocked", can_message: false, can_continue: true,
      budget_exhausted: ["turns"], block_reason: "budget_limit_reached", continue_turn_increment: 30,
      // 50 turns from earlier prompts plus 200 in this window.
      turn_count: 50 + 200, turns_used: 200, max_turns: 200,
      auto_continue_count: 0, max_auto_continues: 2, auto_continue_max_total_turns: 260, allow_leader_auto_continue: true,
    });
    view.renderMemberView();
    expect(head.textContent).toContain("当前窗口 200 / 200 轮");
    expect(head.textContent).toContain("累计已用 250 轮");
    expect(body.textContent).toMatch(/250 [+] 30 = 280，超过累计上限 260/u);
    expect(body.textContent).not.toContain("当前审批模式未上报");
    const grant = actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === "continue");
    expect(grant?.disabled).toBe(false);
    grant!.fire("click");
    await setImmediate();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_member_action", expect.objectContaining({
      action: "continue", extra_turns: 30,
    }));

    findNode.mockReturnValue(legacy);
    view.renderMemberView();
    expect(head.textContent).toContain("当前窗口 0 / 200 轮");
    expect(head.textContent).toContain("累计已用 — 轮");
    expect(body.textContent).toContain("初始额度来源未知");
    expect(body.textContent).toContain("不估算次数");
    expect(body.textContent).not.toMatch(/250|260|280|固定 [+]5/u);
    expect(actions.querySelectorAll("[data-member-action]").some(c => c.dataset.memberAction === "continue")).toBe(false);
  });

  it.each([
    { reason: "budget_limit_reached", exhausted: ["turns", "tokens"], hint: "Token 预算已耗尽" },
    { reason: "budget_limit_reached", exhausted: ["turns", "cost"], hint: "无法计价时先核实费用来源" },
    { reason: "compaction_failed", exhausted: [], hint: "该阻塞不能仅靠增加轮次解除" },
  ])("keeps $hint without offering a turn-only grant even when the arithmetic fits", ({ reason, exhausted, hint }) => {
    const { node, state, view, body, actions } = mount();
    state.snapshot.runtime_connected = true;
    Object.assign(node, {
      state: "blocked", can_message: false, can_continue: false, block_reason: reason, budget_exhausted: exhausted,
      turns_used: 200, max_turns: 200, turn_count: 220, continue_turn_increment: 30,
      auto_continue_count: 0, max_auto_continues: 2, auto_continue_max_total_turns: 260, allow_leader_auto_continue: true,
    });
    view.renderMemberView();
    expect(body.textContent).toMatch(/220 [+] 30 = 250，未超过累计上限 260/u);
    expect(actions.textContent).toContain(hint);
    expect(actions.querySelectorAll("[data-member-action]").some(c => c.dataset.memberAction === "continue")).toBe(false);
  });

  it("preserves composer focus, draft, and unapplied model across expansion and polling", () => {
    const { view, actions, head, state, node } = mount();
    state.snapshot.runtime_connected = true;
    view.renderMemberView();
    const input = actions.get("textarea"), select = actions.get("select");
    expect(input.rows).toBe(2);
    select.value = "model-2";
    input.focus(); input.value = "保留草稿"; input.fire("input");
    const toggle = head.get(".reading-toggle");
    toggle.fire("click");
    node.state = "coding";
    view.renderMemberView();
    toggle.fire("click");
    expect(actions.get("textarea")).toBe(input);
    expect(doc.activeElement).toBe(input);
    expect(input.value).toBe("保留草稿");
    expect(actions.get("select").value).toBe("model-2");
  });

  it.each([true, false])("never sends an unshown turn grant after a model switch (keeps focus: %s)", async keepFocus => {
    const { view, actions, state, node, findNode, runPoll, callServerTool } = mount();
    state.snapshot.runtime_connected = true;
    Object.assign(node, {
      state: "blocked", can_message: false, can_continue: true, block_reason: "budget_limit_reached",
      created_at: "2026-01-01T00:00:00Z", continue_turn_increment: 3, budget_exhausted: ["turns"],
    });
    const action = (name: string) => actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === name)!;
    const grants = () => callServerTool.mock.calls.filter(([tool, args]) => tool === "team_ui_member_action" && args.action === "continue");
    view.renderMemberView();
    expect(action("continue").textContent).toBe("继续执行（+3 轮）");
    const switchButton = action("switch-model");
    actions.get("select").value = "model-2";
    if (keepFocus) switchButton.focus();
    runPoll.mockImplementationOnce(() => {
      findNode.mockReturnValue({ ...node, model_alias: "model-2", continue_turn_increment: 50 });
      view.renderMemberView();
    });
    switchButton.fire("click");
    await setImmediate();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_member_switch_model", expect.objectContaining({ model_alias: "model-2" }));
    expect(runPoll).toHaveBeenCalledOnce();
    if (keepFocus) expect(doc.activeElement?.dataset.memberAction).toBe("switch-model");

    let button = action("continue");
    if (button.disabled) {
      // It is also safe to revoke the stale action until a fresh grant can be displayed and confirmed.
      expect(keepFocus).toBe(true);
      expect(grants()).toHaveLength(0);
      doc.activeElement = null;
      view.renderMemberView();
      button = action("continue");
    }
    expect(button.disabled).toBe(false);
    const labelAtClick = button.textContent;
    const shown = /[+]([0-9]+) 轮/u.exec(labelAtClick)?.[1];
    expect(shown).toBeDefined();
    button.fire("click");
    await setImmediate();
    expect(grants()).toHaveLength(1);
    expect(grants()[0]![1].extra_turns, "actual grant must match the button at click time").toBe(Number(shown));
    expect(labelAtClick).toBe("继续执行（+50 轮）");
  });

  it("does not submit a stale grant before the new amount has been displayed and clicked", async () => {
    const { view, actions, state, node, findNode, callServerTool } = mount();
    state.snapshot.runtime_connected = true;
    Object.assign(node, { state: "blocked", can_message: false, can_continue: true, continue_turn_increment: 3 });
    const button = () => actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === "continue")!;
    const grants = () => callServerTool.mock.calls.filter(([tool, args]) => tool === "team_ui_member_action" && args.action === "continue");
    view.renderMemberView();
    expect(button().textContent).toBe("继续执行（+3 轮）");
    findNode.mockReturnValue({ ...node, continue_turn_increment: 50 });
    button().fire("click");
    await setImmediate();
    expect(grants()).toHaveLength(0);
    view.renderMemberView();
    expect(button().textContent).toBe("继续执行（+50 轮）");
    expect(button().disabled).toBe(false);
    button().fire("click");
    await setImmediate();
    expect(grants()).toHaveLength(1);
    expect(grants()[0]![1].extra_turns).toBe(50);
  });

  it.each([
    { kind: "main", keepFocus: true, down: "pointerdown", up: "pointerup" },
    { kind: "quick", keepFocus: true, down: "keydown", up: "keyup" },
    { kind: "main", keepFocus: false, down: "pointerdown", up: "pointerup" },
    { kind: "quick", keepFocus: false, down: "pointerdown", up: "pointerup" },
  ])("requires a fresh confirmation for $kind after a press spans a refresh (focus: $keepFocus)", async ({ kind, keepFocus, down, up }) => {
    const { view, actions, state, node, findNode, callServerTool } = mount();
    state.snapshot.runtime_connected = true;
    const created_at = "2026-01-01T00:00:00Z";
    Object.assign(node, { state: "blocked", created_at, can_message: true, can_continue: true, continue_turn_increment: 3 });
    const controls = () => actions.querySelectorAll("[data-member-action]").filter(c => c.dataset.memberAction === "continue");
    const grant = () => controls()[kind === "main" ? 0 : 1]!;
    const calls = () => callServerTool.mock.calls.filter(([tool, args]) => tool === "team_ui_member_action" && args.action === "continue");
    const label = (n: number) => kind === "main" ? `继续执行（+${n} 轮）` : `+${n} 轮续跑`;
    const hit = (button: Control) => {
      button.fireInput(up, true);
      if (!button.disabled) button.fireInput("click", false, down === "keydown" ? 0 : 1);
    };
    view.renderMemberView();
    expect(controls()).toHaveLength(2);
    const old = grant();
    expect(old.textContent).toBe(label(3));
    const input = actions.get("textarea");
    input.value = "未发送的草稿";
    input.fire("input");
    old.focus();
    old.fireInput(down, true);
    if (!keepFocus) doc.activeElement = null;
    const refreshed = { ...node, continue_turn_increment: 50 };
    findNode.mockReturnValue(refreshed);
    view.renderMemberView();
    expect(actions.get("textarea").value).toBe("未发送的草稿");
    if (keepFocus) {
      expect(actions.get("textarea")).toBe(input);
      expect(doc.activeElement?.dataset.memberAction).toBe("continue");
    }
    hit(old);
    await setImmediate();
    expect(calls(), "releasing the earlier press must not confirm a different amount").toHaveLength(0);

    view.renderMemberView();
    const fresh = grant();
    expect(fresh.textContent).toBe(label(50));
    expect(fresh.disabled).toBe(false);
    fresh.fireInput(down, true);
    hit(fresh);
    await setImmediate();
    expect(calls()).toHaveLength(1);
    expect(calls()[0]![1]).toMatchObject({ extra_turns: 50, expected_created_at: Date.parse(created_at) });

    // A revocation or replacement between paint and click must invalidate either control.
    findNode.mockReturnValue({ ...refreshed, can_continue: false });
    fresh.fire("click");
    findNode.mockReturnValue({ ...refreshed, created_at: "2026-01-02T00:00:00Z" });
    fresh.fire("click");
    await setImmediate();
    expect(calls()).toHaveLength(1);
  });

  it("does not confuse a live turn block with a terminated member", () => {
    const { view, body, actions, node, state } = mount();
    state.snapshot.runtime_connected = true;
    const created = Date.parse("2026-01-01T00:00:00Z");
    Object.assign(node, { state: "blocked", created_at: new Date(created).toISOString() });
    const live = {
      member_id: node.id, created_at: created, status: "blocked", block_reason: "budget_limit_reached",
      budget: { turns: { used: 3, limit: 3, exhausted: true }, exhausted: ["turns"], can_continue: true },
    };
    expect(memberCapability(live)).toMatchObject({ live: true, can_message: false, can_continue: true });
    expect(applyLiveMemberCapabilities(node, live)).toBe(true);
    view.renderMemberView();
    const blockedText = body.get(".member-recovery-banner").textContent;
    expect(actions.querySelectorAll("[data-member-action]").some(c => c.dataset.memberAction === "continue" && !c.disabled)).toBe(true);

    expect(applyLiveMemberCapabilities(node, { ...live, status: "killed" })).toBe(true);
    node.state = "error";
    view.renderMemberView();
    expect(body.get(".member-recovery-banner").textContent).toContain("进程已结束");
    expect(actions.querySelectorAll("[data-member-action]").some(c => c.dataset.memberAction === "continue")).toBe(false);
    expect(blockedText).not.toContain("进程已结束");
  });

  it.each([
    { reason: "unmeasurable", used: 0, hint: "提额不能解除阻塞" },
    { reason: "exhausted", used: 5, hint: "费用预算已耗尽" },
    { reason: "turns", used: 3, hint: "继续执行（+3 轮）" },
  ])("uses the same-generation $reason block even when the activity state is error", ({ reason, used, hint }) => {
    const { view, actions, body, node, state } = mount();
    state.snapshot.runtime_connected = true;
    const created = Date.parse("2026-01-01T00:00:00Z");
    Object.assign(node, { state: "error", created_at: new Date(created).toISOString() });
    const turns = reason === "turns";
    const budget = turns ? { turns: { used, limit: 3, exhausted: true }, exhausted: ["turns"], can_continue: true }
      : { cost: { used, limit: 5, exhausted: true, ...(reason === "unmeasurable" ? { detail: "missing synthetic pricing" } : {}) },
          exhausted: ["cost"], can_continue: reason === "exhausted" };
    const live = {
      member_id: node.id, status: "blocked", created_at: created, block_reason: "budget_limit_reached",
      continue_turn_increment: 3, budget,
    };
    expect(applyLiveMemberCapabilities(node, live)).toBe(true);
    view.renderMemberView();
    const banner = () => body.get(".member-recovery-banner").textContent;
    const buttons = () => actions.querySelectorAll("[data-member-action]").filter(c => c.dataset.memberAction === "continue" && !c.disabled);
    expect.soft(banner()).toContain("当前受阻");
    expect.soft(banner()).not.toMatch(/已异常中止|进程已结束/u);
    expect.soft(actions.textContent).toContain(hint);
    if (reason === "unmeasurable") expect(actions.textContent).not.toContain("费用预算已耗尽");
    expect(buttons()).toHaveLength(turns ? 1 : 0);

    for (const status of ["failed", "killed"]) {
      expect(applyLiveMemberCapabilities(node, { ...live, status })).toBe(true);
      view.renderMemberView();
      expect(banner()).toContain(status === "failed" ? "已异常中止" : "进程已结束");
      expect(actions.textContent).not.toContain(hint);
      expect(buttons()).toHaveLength(0);
    }
  });

  it("renders actual unmeasurable and exhausted USD windows differently and does not guess for legacy evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-team-03b-cost-view-"));
    const board = new TaskBoard({ workspaceRoot: root });
    const models = join(root, "models.json");
    const model = (modelId: string) => ({
      modelId, protocol: "openai-completions", baseUrl: "https://api.example.test/v1", apiKeyEnv: "TEST_KEY",
    });
    let pricedRequests = 0, unpricedRequests = 0;
    const streamFn: StreamFn = (m) => {
      const priced = m.id === "priced";
      const usd = priced ? (++pricedRequests === 1 ? 5 : 1) : 0;
      if (!priced) unpricedRequests++;
      const reply: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text: "synthetic reply" }],
        api: m.api, provider: m.provider, model: m.id, stopReason: "stop", timestamp: Date.now(),
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: usd, output: 0, cacheRead: 0, cacheWrite: 0, total: usd } },
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: reply });
        stream.end(reply);
      });
      return stream;
    };
    const runtime = new ExternalRuntime({
      policyText: "synthetic fixture", home: root, globalConfigPath: models,
      env: { TEST_KEY: "sk-synthetic-1234567890" }, streamFn,
    });
    try {
      await writeFile(models, JSON.stringify({ models: { priced: model("priced"), unpriced: model("unpriced") } }));
      const settled = async (id: string) => {
        await runtime.wait(board, { memberIds: [id], mode: "all", timeoutSeconds: 5 });
        const snapshot = await runtime.status(board, id);
        if (!("status" in snapshot)) throw new Error("expected one member snapshot");
        return snapshot;
      };
      const start = async (name: string) => settled((await runtime.spawn(board, {
        name, modelAlias: name, rolePrompt: "fixture", initialMessage: "reply", maxCostUsd: 5, maxTurns: 3,
      })).member_id);
      const unknown = await start("unpriced");
      const measured = await start("priced");
      expect(unknown).toMatchObject({ status: "blocked", budget: { cost: { used: 0, limit: 5, exhausted: true }, can_continue: false } });
      expect(measured).toMatchObject({ status: "blocked", budget: { cost: { used: 5, limit: 5, exhausted: true }, can_continue: true } });
      expect(unknown.budget.cost?.detail).toContain("no pricing");
      expect(measured.budget.cost?.detail).toBeUndefined();

      // Both reach the same proposed ceiling. Unmeasurable cost rejects that preview without a partial grant.
      const grant = { extraCostUsd: 5, extraTurns: 1, source: "user" } as const;
      await expect(runtime.continueMember(board, unknown.member_id, grant)).rejects.toMatchObject({
        code: "TEAM_CONFLICT", details: { dimension: "cost", used: 0, limit: 10 },
      });
      expect(await runtime.status(board, unknown.member_id)).toEqual(unknown);
      expect(unpricedRequests).toBe(1);
      await runtime.continueMember(board, measured.member_id, grant);
      const resumed = await settled(measured.member_id);
      expect(resumed).toMatchObject({ status: "idle", budget: { cost: { used: 6, limit: 10, exhausted: false } } });
      expect(pricedRequests).toBe(2);

      const { view, actions, state, findNode } = mount();
      const project = (source: MemberSnapshot): UiNode => {
        const node: UiNode = {
          id: source.member_id, label: source.model_alias, avatar_key: "test", kind: "external",
          state: source.status === "blocked" ? "blocked" : "idle", task_ids: [], logs: [],
          created_at: new Date(source.created_at).toISOString(),
        };
        expect(applyLiveMemberCapabilities(node, source)).toBe(true);
        return node;
      };
      const render = (raw: UiNode) => {
        const snapshot = readSnapshot({ board_id: "test", runtime_connected: true, nodes: [raw] });
        const ui = snapshot?.nodes[0];
        if (!snapshot || !ui) throw new Error("expected one parsed member node");
        state.snapshot = { runtime_connected: snapshot.runtime_connected === true };
        state.selectedNodeId = ui.id;
        findNode.mockReturnValue(ui);
        view.renderMemberView();
        expect(actions.querySelectorAll("[data-member-action]").some(c => c.dataset.memberAction === "continue")).toBe(false);
        return actions.textContent;
      };
      const unpriced = project(unknown), paid = project(measured);
      expect.soft(unpriced).toMatchObject({ budget_cost_reason: "unmeasurable", can_continue: false });
      expect.soft(paid).toMatchObject({ budget_cost_reason: "exhausted", can_continue: false });
      expect(JSON.stringify(unpriced)).not.toContain(unknown.budget.cost!.detail!);
      const unpricedText = render(unpriced), paidText = render(paid);
      expect.soft(unpricedText).toMatch(/无法(?:计价|核价|核实费用)|费用[^。；]{0,8}不可(?:计价|核算)/u);
      expect.soft(unpricedText).toMatch(/(?:提额|(?:提高|增加|追加)[^。；]{0,8}(?:额度|上限))[^。；]{0,12}(?:不能|不会|无法)[^。；]{0,8}(?:解除|恢复|继续|续跑)/u);
      expect.soft(unpricedText).not.toContain("费用预算已耗尽");
      expect.soft(paidText).toContain("费用预算已耗尽");
      expect.soft(paidText).toContain("请由 Lead 追加额度");
      expect.soft(paidText).not.toBe(unpricedText);
      expect(render(project(resumed))).not.toContain("费用预算已耗尽");

      const legacy = { ...paid, id: "ext:legacy" };
      Reflect.deleteProperty(legacy, "budget_cost_reason");
      const oldText = render(legacy);
      expect.soft(oldText).toMatch(/(?:若|如果)[^。；]{0,12}费用预算已耗尽/u);
      expect.soft(oldText).toContain("无法计价时先核实费用来源");
    } finally {
      try {
        await runtime.close();
        await board.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }, 20_000);

  it("uses the latest native activity without requesting an external transcript", () => {
    const { view, node, body, callServerTool } = mount("native");
    node.logs.push({ at: "", state: "idle", label: "旧活动" }, { at: "", state: "thinking", label: "**最新活动**" });
    view.renderMemberView();
    expect(body.get(".member-preview").get("strong").textContent).toBe("最新活动");
    expect(body.textContent).not.toContain("旧活动");
    expect(body.get(".member-preview-open").hidden).toBe(true);
    expect(callServerTool).not.toHaveBeenCalled();
  });

  it.each(["native", "lead"] as const)("keeps %s relay available across focused polls and send completion", async kind => {
    const { view, actions, node, sendMessage, state } = mount(kind);
    const request = deferred();
    sendMessage.mockReturnValueOnce(request.promise);
    view.renderMemberView();
    const input = actions.get("textarea");
    const button = actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === "relay")!;
    input.focus(); input.value = "请求转达"; input.fire("input");
    node.state = "blocked";
    view.renderMemberView();
    expect(button.disabled).toBe(false);
    button.fire("click");
    view.renderMemberView();
    expect(button.disabled).toBe(true);
    input.value = "下一条"; input.fire("input");
    request.resolve({});
    await setImmediate();
    expect(button.disabled).toBe(false);
    expect(actions.get("textarea")).toBe(input);
    expect(input.value).toBe("下一条");
    state.statusKind = "error";
    view.renderMemberView();
    expect(button.disabled).toBe(true);
  });

  it("keeps one mini sprite mounted over identical polls and repaints on resource or activity change", () => {
    const { view, body, mini, node } = mount();
    view.renderMemberView();
    const strip = mini.get(".sprite-strip");
    view.renderMemberView(); view.renderMemberView();
    node.label = "Renamed worker";
    view.renderMemberView();
    expect(mini.get(".sprite-strip")).toBe(strip);
    expect(body.querySelector(".sprite-strip")).toBeNull();
    expect(body.querySelector(".detail-member-avatar")).toBeNull();
    for (let cursor: Control | null = strip; cursor; cursor = cursor.parentElement) expect(cursor.removals).toBe(0);
    expect(strip.style.setProperty).toHaveBeenCalledWith("--sprite-duration", "0.5s");
    node.avatar_key = "new";
    view.renderMemberView();
    expect(mini.get(".sprite-strip")).not.toBe(strip);
    node.state = "idle";
    view.renderMemberView();
    expect(mini.querySelector(".sprite-strip")).toBeNull();
  });

  it("keeps portrait and metadata in the same header in floating, expanded and standalone modes", async () => {
    const f = mount("external", null, undefined, "original.png");
    f.node.model_alias = f.node.label;
    f.node.protocol = "example" as typeof f.node.protocol;
    f.node.read_only = true;
    f.callServerTool.mockImplementation(async name => ({ structuredContent: name === "team_ui_avatar_portrait_get"
      ? { src: "data:image/png;base64,AAAA" } : { entries: [] } }));
    f.view.renderMemberView();
    const meta = f.head.get("#member-head-meta");
    const portrait = f.head.get(".detail-portrait-toggle");
    expect(portrait.hidden).toBe(false);
    expect(portrait.attributes.get("aria-controls")).toBe("member-mini");
    expect(f.elements.memberModel.hidden).toBe(true);
    expect(meta.get(".detail-meta").textContent).toContain("example");
    expect(meta.get(".detail-meta").textContent).toContain("只读");
    expect(f.body.querySelector(".detail-meta")).toBeNull();
    expect(f.body.querySelector(".member-turns")).toBeNull();
    portrait.fire("click");
    await setImmediate();
    expect(f.mini.dataset.original).toBe("true");
    expect(portrait.attributes.get("aria-pressed")).toBe("true");
    f.head.get(".reading-toggle").fire("click");
    expect(f.head.get("#member-head-meta")).toBe(meta);
    expect(meta.get(".member-turn-progress").max).toBe(30);
    f.state.standaloneMember = { memberId: f.node.id };
    f.node.model_alias = "different-model";
    f.view.renderMemberView();
    expect(f.head.get(".detail-portrait-toggle")).toBe(portrait);
    expect(f.elements.memberModel.hidden).toBe(false);
    expect(f.mini.dataset.original).toBe("true");
    portrait.fire("click");
    expect(portrait.attributes.get("aria-pressed")).toBe("false");
    expect(f.mini.get(".sprite-strip")).toBeTruthy();
  });

  it.each(["incarnation", "session"])("ignores a late preview from the previous %s with the same member ID", async change => {
    const { view, body, callServerTool, node, state } = mount();
    const request = deferred();
    callServerTool.mockReturnValueOnce(request.promise).mockResolvedValueOnce(preview("新成员"));
    view.renderMemberView(); view.renderMemberView();
    expect(callServerTool).toHaveBeenCalledTimes(1);
    if (change === "session") state.sessionGeneration++;
    else node.created_at = "2026-01-01T00:00:00Z";
    view.renderMemberView();
    expect(callServerTool.mock.calls[0]?.[2]?.signal.aborted).toBe(true);
    await setImmediate();
    request.resolve(preview("旧成员"));
    await setImmediate();
    expect(body.textContent).toContain("新成员");
    expect(body.textContent).not.toContain("旧成员");
    view.closeMember();
    expect(body.childElementCount).toBe(0);
  });
});

describe("P2-08 relay requires a real host", () => {
  const unreachable = async (): Promise<Response> => { throw new Error("unexpected fetch"); };
  function frame(posted: unknown[], extra: Partial<FakeHostWindow> = {}): FakeHostWindow {
    return {
      location: { origin: "http://127.0.0.1:9", protocol: "http:", hostname: "127.0.0.1", search: "" },
      document: { querySelector: () => null },
      postMessage: (message: unknown) => { posted.push(message); },
      ...extra,
    };
  }
  function hostBridge(view: FakeHostWindow): RelayBridge {
    if (createHostTransport === null) throw new Error("the host-transport bundle did not load");
    vi.stubGlobal("window", view);
    return createHostTransport({ baseUrl: "http://127.0.0.1:9", fetchImpl: unreachable as unknown as typeof fetch });
  }
  it.each(["accepted", "unsupported", "declined", "rejected"] as const)("reports a %s Sidecar URI without posting to the parent", async mode => {
    const posted: unknown[] = [];
    const parentPosted: unknown[] = [];
    const openUri = vi.fn(async (_uri: string) => {
      if (mode === "rejected") throw new Error("open failed");
      if (mode === "declined") return false;
    });
    const host = frame(posted, { sidecar: mode === "unsupported" ? {} : { openUri } });
    host.parent = host.top = frame(parentPosted);
    try {
      const uri = "file:///workspace/src/example.ts";
      const bridge = hostBridge(host);
      expect(await bridge.openDeepLink!(uri)).toBe(mode === "accepted");
      expect(openUri.mock.calls).toEqual(mode === "unsupported" ? [] : [[uri]]);
      expect([...posted, ...parentPosted]).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  function relayButton(actions: Control): Control {
    return actions.querySelectorAll("[data-member-action]").find(c => c.dataset.memberAction === "relay")!;
  }
  function keyOf(node: UiNode): string {
    return node.id + "\u0000" + node.created_at!;
  }

  // Exercise the SDK's real ui/message request and response validation, with
  // an in-memory wire to drive the host's result without browser timing.
  async function withMcpApp(
    onmessage: AppBridge["onmessage"] | undefined,
    run: (app: App) => Promise<void>,
    capabilities: NonNullable<ReturnType<App["getHostCapabilities"]>> = { message: { text: {} } },
  ) {
    const app = new App({ name: "relay-view", version: "1.0.0" }, {}, { autoResize: false });
    const host = new AppBridge(null, { name: "relay-host", version: "1.0.0" }, capabilities);
    if (onmessage) host.onmessage = onmessage;
    const [viewWire, hostWire] = InMemoryTransport.createLinkedPair();
    await host.connect(hostWire);
    try {
      await app.connect(viewWire);
      await run(app);
    } finally { await host.close(); }
  }

  type RelayFixture = ReturnType<typeof mount>;
  const relayPaths = ["Sidecar", "MCP App"] as const;
  async function withRelayHost(path: typeof relayPaths[number], decide: (text: string) => Promise<boolean>, run: (fixture: RelayFixture) => Promise<void>) {
    if (path === "MCP App") {
      await withMcpApp(async ({ content }) => {
        const block = content[0];
        if (block?.type !== "text") throw new Error("expected a relay text block");
        return { isError: !(await decide(block.text)) };
      }, (app) => run(mount("native", null, app)));
      return;
    }
    const posted: unknown[] = [];
    const parentPosted: unknown[] = [];
    const host = frame(posted, { sidecar: { agent: { sendMessage: decide } } });
    host.parent = host.top = frame(parentPosted);
    try {
      await run(mount("native", hostBridge(host)));
      expect(posted).toEqual([]);
      expect(parentPosted).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  }

  const workspaceA = "/workspace-a", workspaceB = "/workspace-b";
  const otherMemberKey = "another-member\u0000another-incarnation";
  function prepareRelay({ view, state, node }: RelayFixture) {
    state.workspaceRoot = workspaceA;
    node.created_at = "2026-01-01T01:00:00Z";
    view.renderMemberView();
  }
  function typeRelay({ actions }: RelayFixture, text: string) {
    const input = actions.get("textarea");
    input.value = text;
    input.fire("input");
  }
  function switchWorkspace({ view, state }: RelayFixture, stash: DraftStash, workspaceRoot: string) {
    // Like main.ts, stow before replacing maps, then restore after installing
    // the new session. Keep the same board ID/member across worktrees.
    stash.stow(boardDraftKey(state.workspaceRoot, state.boardId), state);
    view.closeMember();
    state.sessionGeneration++;
    state.workspaceRoot = workspaceRoot;
    state.token = "view:" + workspaceRoot;
    state.drafts = {};
    state.draftVersions = {};
    state.relayDrafts = {};
    state.relayDraftVersions = {};
    state.sending = state.relaySending = false;
    const restored = stash.restore(boardDraftKey(workspaceRoot, state.boardId), state);
    view.renderMemberView();
    return restored;
  }

  describe.each(relayPaths)("%s relay settlement", (path) => {
    it("reports an explicit refusal and keeps the exact current draft", async () => {
      const decide = vi.fn(async (_text: string) => false);
      await withRelayHost(path, decide, async fixture => {
        const { actions, node, state, showToast } = fixture;
        prepareRelay(fixture);
        const original = "  原始转达草稿\n";
        typeRelay(fixture, original);
        state.relayDrafts[otherMemberKey] = "另一成员的草稿";
        relayButton(actions).fire("click");
        await setImmediate();
        expect(decide).toHaveBeenCalledExactlyOnceWith("通过宿主转达给 Worker：原始转达草稿");
        expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("草稿已保留"), "error");
        expect(state.relayDrafts[keyOf(node)]).toBe(original);
        expect(actions.get("textarea").value).toBe(original);
        expect(state.relayDrafts[otherMemberKey]).toBe("另一成员的草稿");
        expect(relayButton(actions).disabled).toBe(false);
      });
    });

    it("does not delete the original board cache when the host refuses after leaving", async () => {
      const pending = deferred<boolean>();
      const decide = vi.fn((_text: string) => pending.promise);
      await withRelayHost(path, decide, async fixture => {
        const { actions, node, state, showToast } = fixture;
        const stash = new DraftStash();
        prepareRelay(fixture);
        typeRelay(fixture, "原板唯一草稿");
        relayButton(actions).fire("click");
        await setImmediate();
        expect(decide).toHaveBeenCalledExactlyOnceWith("通过宿主转达给 Worker：原板唯一草稿");
        expect(state.relaySending).toBe(true);

        expect(switchWorkspace(fixture, stash, workspaceB)).toBe(false);
        typeRelay(fixture, "另一板的新输入");
        pending.resolve(false);
        await setImmediate();
        expect(showToast).not.toHaveBeenCalled();
        expect(actions.get("textarea").value).toBe("另一板的新输入");
        expect(state.relayDrafts[keyOf(node)]).toBe("另一板的新输入");
        expect(switchWorkspace(fixture, stash, workspaceA)).toBe(true);
        expect(actions.get("textarea").value).toBe("原板唯一草稿");
        expect(state.relayDrafts[keyOf(node)]).toBe("原板唯一草稿");
        expect(switchWorkspace(fixture, stash, workspaceB)).toBe(true);
        expect(actions.get("textarea").value).toBe("另一板的新输入");
      });
    });

    it.each([
      { edit: "a manual clear", finalText: "" },
      { edit: "new input", finalText: "在途时的新草稿" },
    ])("ignores an older success after A→B→A retyping, then preserves $edit on refusal", async ({ finalText }) => {
      const old = deferred<boolean>(), current = deferred<boolean>();
      const decide = vi.fn<(text: string) => Promise<boolean>>()
        .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
      await withRelayHost(path, decide, async fixture => {
        const { actions, node, state, showToast } = fixture;
        const stash = new DraftStash();
        prepareRelay(fixture);
        typeRelay(fixture, "同一文本");
        relayButton(actions).fire("click");
        await setImmediate();
        expect(decide).toHaveBeenCalledTimes(1);

        switchWorkspace(fixture, stash, workspaceB);
        typeRelay(fixture, "另一板的草稿");
        expect(switchWorkspace(fixture, stash, workspaceA)).toBe(true);
        expect(actions.get("textarea").value).toBe("同一文本");
        typeRelay(fixture, "");
        typeRelay(fixture, "同一文本");
        state.relayDrafts[otherMemberKey] = "另一成员的草稿";
        relayButton(actions).fire("click");
        await setImmediate();
        expect(decide).toHaveBeenCalledTimes(2);

        old.resolve(true);
        await setImmediate();
        expect(showToast).not.toHaveBeenCalled();
        expect(relayButton(actions).disabled).toBe(true);
        expect(actions.get("textarea").value).toBe("同一文本");
        expect(state.relayDrafts[keyOf(node)]).toBe("同一文本");
        expect(state.relayDrafts[otherMemberKey]).toBe("另一成员的草稿");

        typeRelay(fixture, finalText);
        current.resolve(false);
        await setImmediate();
        expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("草稿已保留"), "error");
        expect(relayButton(actions).disabled).toBe(false);
        expect(actions.get("textarea").value).toBe(finalText);
        expect(state.relayDrafts[keyOf(node)]).toBe(finalText);
        expect(state.relayDrafts[otherMemberKey]).toBe("另一成员的草稿");
        expect(switchWorkspace(fixture, stash, workspaceB)).toBe(true);
        expect(actions.get("textarea").value).toBe("另一板的草稿");
      });
    });
  });

  async function expectAppRelayHandover(fixture: RelayFixture) {
    const { actions, node, state, showToast } = fixture;
    prepareRelay(fixture);
    typeRelay(fixture, "要转达的内容");
    state.relayDrafts[otherMemberKey] = "另一成员的草稿";
    relayButton(actions).fire("click");
    await setImmediate();
    expect(state.relayDrafts[keyOf(node)]).toBe("");
    expect(actions.get("textarea").value).toBe("");
    expect(state.relayDrafts[otherMemberKey]).toBe("另一成员的草稿");
    expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("宿主"), "ok");
    expect(String(showToast.mock.calls[0]?.[0])).not.toMatch(/已收到|已送达|已交给 Lead/);
  }

  it.each([
    { kind: "empty result", result: {} },
    { kind: "isError: false", result: { isError: false } },
  ])("hands off through the MCP App on a successful $kind", async ({ result }) => {
    await withMcpApp(async () => result, app => expectAppRelayHandover(mount("native", null, app)));
  });

  it.each([
    { name: "no conversation capabilities", capabilities: { serverTools: {} } },
    { name: "context updates and image-only messages", capabilities: { updateModelContext: { text: {} }, message: { image: {} } } },
  ])("keeps the editable native relay draft with $name", async ({ capabilities }) => {
    await withMcpApp(undefined, async app => {
      const sendMessage = vi.spyOn(app, "sendMessage");
      const updateModelContext = vi.spyOn(app, "updateModelContext");
      const fixture = mount("native", null, app);
      const { view, actions, node, state, showToast } = fixture;
      prepareRelay(fixture);
      typeRelay(fixture, "不经宿主发送的草稿");
      const input = actions.get("textarea");
      expect(input.disabled).toBe(false);
      expect(relayButton(actions).disabled).toBe(true);
      expect(actions.get(".member-relay-hint").textContent).toContain("草稿可继续编辑或复制");
      expect(input.fireInput("keydown", false, 1, "Enter").preventDefault).not.toHaveBeenCalled();
      // Even a synthetic click on the disabled control must not send a request.
      relayButton(actions).fire("click");
      view.renderMemberView();
      await setImmediate();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(updateModelContext).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
      expect(state.relayDrafts[keyOf(node)]).toBe("不经宿主发送的草稿");
      expect(actions.get("textarea").value).toBe("不经宿主发送的草稿");
      expect(hasUnsentDraft(state)).toBe(true);
    }, capabilities);
  });

  it("also supports an App sendMessage implementation that resolves undefined", async () => {
    // Undefined is a compatibility case at the injected App boundary, not
    // a valid result object on the SDK wire.
    const fixture = mount("native");
    fixture.sendMessage.mockResolvedValueOnce(undefined);
    await expectAppRelayHandover(fixture);
    expect(fixture.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps new input when the MCP App rejects an in-flight request", async () => {
    const reply = deferred<never>();
    const handleMessage = vi.fn(() => reply.promise);
    await withMcpApp(handleMessage, async app => {
      const fixture = mount("native", null, app);
      const { actions, node, state, showToast } = fixture;
      prepareRelay(fixture);
      typeRelay(fixture, "发出的第一版");
      relayButton(actions).fire("click");
      await setImmediate();
      expect(handleMessage).toHaveBeenCalledTimes(1);
      typeRelay(fixture, "在途时的新草稿");
      reply.reject(new Error("host offline"));
      await setImmediate();
      expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("草稿已保留"), "error");
      expect(state.relayDrafts[keyOf(node)]).toBe("在途时的新草稿");
      expect(actions.get("textarea").value).toBe("在途时的新草稿");
    });
  });

  it("keeps the relay draft across a board switch and reports failure without a host", async () => {
    const posted: unknown[] = [];
    const host = frame(posted);
    host.parent = host; host.top = host;
    try {
      const bridge = hostBridge(host);
      const { view, state, node, actions, showToast } = mount("native", bridge);
      state.snapshot.runtime_connected = true;
      node.created_at = "2026-01-01T01:00:00Z";
      view.renderMemberView();
      const key = keyOf(node);
      const input = actions.get("textarea");
      input.value = "请转达给 Lead 的原文"; input.fire("input");
      relayButton(actions).fire("click");
      await setImmediate();
      expect(posted).toEqual([]);
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(showToast.mock.calls[0]?.[1]).toBe("error");
      const message = String(showToast.mock.calls[0]?.[0]);
      expect(message).toContain("转达");
      expect(message).not.toMatch(/已交给宿主|已收到|已发送|已送达/);
      expect(state.relayDrafts[key]).toBe("请转达给 Lead 的原文");
      expect(hasUnsentDraft(state)).toBe(true);
      const stash = new DraftStash();
      const boardA = boardDraftKey("/workspace", "board-a");
      expect(stash.stow(boardA, state)).toBe(true);
      view.closeMember();
      state.sessionGeneration += 1;
      state.relayDrafts = Object.create(null) as Record<string, string>;
      state.relayDraftVersions = Object.create(null) as Record<string, number>;
      expect(stash.restore(boardA, state)).toBe(true);
      view.renderMemberView();
      expect(state.relayDrafts[key]).toBe("请转达给 Lead 的原文");
      expect(actions.get("textarea").value).toBe("请转达给 Lead 的原文");
    } finally { vi.unstubAllGlobals(); }
  });

  it("clears only the handed-over draft when the injected host API accepts it", async () => {
    const posted: unknown[] = []; const sent: string[] = [];
    const host = frame(posted, { sidecar: { agent: { sendMessage: async (value: string) => { sent.push(value); return true; } } } });
    host.parent = host; host.top = host;
    try {
      const bridge = hostBridge(host);
      const { view, state, node, actions, showToast } = mount("lead", bridge);
      state.snapshot.runtime_connected = true;
      node.created_at = "2026-01-01T01:00:00Z";
      view.renderMemberView();
      const input = actions.get("textarea");
      input.value = "请求 Lead 转达"; input.fire("input");
      relayButton(actions).fire("click");
      await setImmediate();
      expect(posted).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("请求 Lead 转达");
      expect(state.relayDrafts[keyOf(node)]).toBe("");
      expect(actions.get("textarea").value).toBe("");
      expect(showToast.mock.calls[0]?.[1]).toBe("ok");
      const message = String(showToast.mock.calls[0]?.[0]);
      expect(message).toContain("宿主");
      expect(message).not.toMatch(/已收到|已送达|已交给 Lead/);
    } finally { vi.unstubAllGlobals(); }
  });

  it("still relays through a supported embedded parent frame", async () => {
    const parentPosted: unknown[] = []; const posted: unknown[] = [];
    const parent = frame(parentPosted);
    const host = frame(posted);
    host.parent = parent; host.top = parent;
    try {
      const bridge = hostBridge(host);
      const { view, state, node, actions, showToast } = mount("native", bridge);
      state.snapshot.runtime_connected = true;
      node.created_at = "2026-01-01T01:00:00Z";
      view.renderMemberView();
      const input = actions.get("textarea");
      input.value = "嵌入页转达"; input.fire("input");
      relayButton(actions).fire("click");
      await setImmediate();
      expect(posted).toEqual([]);
      expect(parentPosted).toHaveLength(1);
      expect(parentPosted[0]).toMatchObject({ type: "send-message" });
      expect(state.relayDrafts[keyOf(node)]).toBe("");
      expect(showToast.mock.calls[0]?.[1]).toBe("ok");
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps text typed while a relay is in flight and other drafts when the old reply lands", async () => {
    const pending = deferred();
    const sendHostPrompt = vi.fn<(text: string) => Promise<boolean>>();
    sendHostPrompt.mockReturnValueOnce(pending.promise as Promise<boolean>);
    const { view, state, node, actions } = mount("native", { sendHostPrompt });
    state.snapshot.runtime_connected = true;
    node.created_at = "2026-01-01T01:00:00Z";
    view.renderMemberView();
    const key = keyOf(node);
    const input = actions.get("textarea");
    input.value = "第一版"; input.fire("input");
    relayButton(actions).fire("click");
    input.value = "在途时的新文"; input.fire("input");
    state.relayDrafts["other-member\u0000incarnation"] = "另一个成员的草稿";
    pending.resolve(true);
    await setImmediate();
    expect(sendHostPrompt).toHaveBeenCalledTimes(1);
    expect(state.relayDrafts[key]).toBe("在途时的新文");
    expect(actions.get("textarea").value).toBe("在途时的新文");
    expect(state.relayDrafts["other-member\u0000incarnation"]).toBe("另一个成员的草稿");
  });

  it("keeps the standalone member page read-only for relay", async () => {
    const sendHostPrompt = vi.fn<(text: string) => Promise<boolean>>();
    const { view, state, node, actions, showToast } = mount("native", { sendHostPrompt });
    state.snapshot.runtime_connected = true;
    node.created_at = "2026-01-01T01:00:00Z";
    state.relayDrafts[keyOf(node)] = "只读页保留的草稿";
    state.standaloneMember = { memberId: node.id };
    view.renderMemberView();
    expect(actions.querySelector("[data-member-action]")).toBeNull();
    expect(actions.querySelectorAll("textarea")).toHaveLength(0);
    expect(actions.textContent).toContain("独立只读");
    expect(actions.textContent).not.toContain("请求 Lead 转达");
    expect(state.relayDrafts[keyOf(node)]).toBe("只读页保留的草稿");
    expect(sendHostPrompt).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });
});
