import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readBoardActivity, updateBoardActivity } from "../src/activity.js";
import { TaskBoard } from "../src/task-board.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";
import type { UiSnapshot } from "../src/ui/contract.js";

// Exercise the browser UI against the real snapshot projection and reader without mounting the MCP host.
class Control {
  readonly dataset: Record<string, string> = {};
  readonly handlers = new Map<string, () => void>();
  readonly attributes = new Map<string, string>();
  readonly classList = { add() {}, toggle() {}, contains() { return false; } };
  readonly style = { setProperty() {} };
  parent?: Control;
  id = "";
  title = "";
  hidden = false;
  scrollTop = 0;
  children: Control[] = [];
  textContent = "";
  value = "";
  className = "";
  disabled = false;
  checked = false;
  onclick: (() => void) | null = null;
  constructor(readonly tag = "div") {}
  get text(): string { return [this.textContent, ...this.children.map(child => child.text)].join(" "); }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  toggleAttribute() {}
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
  }
  append(...nodes: Control[]) { for (const child of nodes) child.parent = this; this.children.push(...nodes); }
  replaceChildren(...nodes: Control[]) { this.children = []; this.append(...nodes); }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  fire(name: string) {
    const listener = this.handlers.get(name);
    if (!listener) throw new Error(`Missing ${name} handler`);
    listener();
  }
  focus() {}
  matches() { return false; }
  contains() { return false; }
  querySelectorAll(selector: string): Control[] {
    return this.children.flatMap(child => {
      const matched = selector.startsWith(".") ? child.className.split(" ").includes(selector.slice(1))
        : selector.startsWith("#") ? child.id === selector.slice(1)
        : selector.startsWith("textarea") && child.tag === "textarea";
      return [...(matched ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
}

type Views = {
  readSnapshot(data: unknown): UiSnapshot;
  createChromeView(ctx: unknown, actions: unknown): { setStatsPopoverOpen(open: boolean): void };
  createMemberView(ctx: unknown, actions: unknown): { renderMemberView(): void };
};

let script: Script;
let views: Views;
let readerViews: Views;
function createViews(): Views {
  const copy = vi.fn(async (_path: string) => {});
  return script.runInNewContext({
    document: {
      hidden: true,
      documentElement: new Control("html"),
      addEventListener() {}, removeEventListener() {},
      createElement: (tag: string) => new Control(tag),
      createElementNS: (_ns: string, tag: string) => new Control(tag),
      createDocumentFragment: () => new Control(),
    },
    HTMLElement: Control,
    window: {
      setTimeout() {}, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
      matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
    },
    navigator: { clipboard: { writeText: copy } },
  }) as Views;
}
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["snapshot-reader", "chrome-view", "member-view"]
        .map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "Views", format: "iife", write: false,
  });
  script = new Script(outputFiles[0]!.text + "\nViews;");
  readerViews = createViews();
});

function mount() {
  views = createViews();
  const fields = new Map<string, Control>();
  const control = (name: string) => {
    if (!fields.has(name)) fields.set(name, new Control());
    return fields.get(name)!;
  };
  const elements = new Proxy({ memberTabs: [] }, {
    get: (target, key: string) => key === "memberTabs" ? target.memberTabs : control(key),
  });
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const state = {
    token: "", statusKind: "none", standaloneMember: null, sidecarBridge: null, availableModelAliases: [],
    showManualWorktreeMerge: false, boardId: "cost",
    memberTab: "overview", selectedNodeId: "", surface: "member", selectedTaskId: "", drawerOpen: true,
    drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {},
    snapshot: views.readSnapshot({ board_id: "cost" }),
  };
  const ctx = {
    state, elements, callServerTool, avatarFor: () => undefined, showToast: vi.fn(),
    findNode: (id: string) => state.snapshot.nodes.find(node => node.id === id) ?? null,
    findTask: (id: string) => state.snapshot.tasks.find(task => task.id === id) ?? null,
    app: { sendMessage: callServerTool },
  };
  return { ctx, state, control };
}

function descendants(root: Control): Control[] {
  return root.children.flatMap(child => [child, ...descendants(child)]);
}

function metric(panel: Control, label: string): string | undefined {
  const box = descendants(panel).find(node =>
    node.className.split(" ").includes("stats-popover-metric") && node.children[0]?.textContent === label);
  return box?.children[1]?.textContent;
}

function modelAliases(panel: Control): Control[] {
  return descendants(panel).filter(node => node.className.split(" ").includes("stats-model-alias"));
}

function modelPercents(panel: Control): string[] {
  return descendants(panel).filter(node => node.className.split(" ").includes("stats-model-pct")).map(node => node.textContent);
}

// Visible USD cost note contract (short copy):
// 费用来源：外部队友已上报活动，按配置单价估算或采用供应商回报（不能逐条区分）；非账单，含已上报缓存读写与压缩摘要，不含 Lead 与原生成员。
// 费用未完整报告时按 Token 占比。
const costSourceFacts = [
  "来源", "外部队友", "非账单", "配置单价", "供应商回报", "不能逐条区分",
  "缓存读写", "压缩摘要", "不含 Lead", "原生成员",
];
const partialShareNote = "费用未完整报告时按 Token 占比";
function expectCostSourceDisclosure(panel: Control): void {
  for (const fact of costSourceFacts) expect(panel.text).toContain(fact);
}

function openStats(ctx: unknown, control: (name: string) => Control): Control {
  views.createChromeView(ctx, {}).setStatsPopoverOpen(true);
  const panel = control("statsPopover");
  const toggle = descendants(panel).find(node => node.className.split(" ").includes("stats-model-toggle"));
  expect(toggle).toBeDefined();
  toggle!.fire("click");
  return control("statsPopover");
}

function renderMember(ctx: unknown, state: { surface: string; selectedNodeId: string; memberTab: string }, id: string, control: (name: string) => Control): Control {
  state.surface = "member";
  state.selectedNodeId = id;
  state.memberTab = "overview";
  views.createMemberView(ctx, {}).renderMemberView();
  return control("memberBody");
}

function usageRow(model_alias: string, priced: boolean, cost_usd?: number) {
  return {
    model_alias, protocol: "openai-completions", requests: 1,
    input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 150,
    priced,
    ...(cost_usd === undefined ? {} : { cost_usd }),
  };
}

type RawSnapshot = {
  totals?: { by_model?: Record<string, unknown>[] } & Record<string, unknown>;
};

async function project(board: TaskBoard): Promise<{ snap: UiSnapshot; raw: RawSnapshot }> {
  const json = JSON.stringify(await buildUiSnapshot(board, {}));
  const raw = JSON.parse(json) as RawSnapshot;
  return { snap: readerViews.readSnapshot(raw), raw };
}

describe("E2-1 explicit zero and unpriced cost chain", () => {
  let board: TaskBoard;
  beforeEach(() => {
    board = new TaskBoard({ workspaceRoot: mkdtempSync(join(tmpdir(), "agy-e2-cost-")), boardId: "cost" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await board.close();
    rmSync(board.workspaceRoot, { recursive: true, force: true });
  });

  it("renders explicit zero end-to-end as $0.00 instead of unknown or omitted", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push({
        kind: "external", role: "worker", member_id: "ext:free", label: "free", state: "idle",
        state_at: at, updated_at: at, logs: [], model_alias: "free",
        usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 0,
        usage_by_model: [usageRow("free", true, 0)],
      });
    });
    const stored = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    const storedFree = stored?.members.find(member => member.member_id === "ext:free");
    expect(storedFree?.cost_usd).toBe(0);
    expect(storedFree?.usage_by_model?.[0]?.cost_usd).toBe(0);

    const { snap, raw } = await project(board);
    expect(raw.totals).toMatchObject({ total_tokens: 150, cost_usd: 0 });
    expect(raw.totals).not.toHaveProperty("cost_partial");
    expect(snap.nodes.find(node => node.kind === "lead")?.usage).toBeUndefined();
    expect(snap.nodes.find(node => node.id === "ext:free")).toMatchObject({ cost_usd: 0 });
    expect(snap.nodes.find(node => node.id === "ext:free")).not.toHaveProperty("cost_partial");
    expect(snap.totals).toMatchObject({ total_tokens: 150, cost_usd: 0 });
    expect(snap.totals).not.toHaveProperty("cost_partial");
    expect(snap.totals?.by_model?.[0]).toMatchObject({ alias: "free", total_tokens: 150, cost_usd: 0 });
    expect(snap.totals?.by_model?.[0]).not.toHaveProperty("cost_partial");

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "估算费用")).toBe("$0.00");
    expect(metric(panel, "已知费用（部分）")).toBeUndefined();
    expectCostSourceDisclosure(panel);
    expect(panel.text).not.toContain("费用未完整");
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.textContent).toBe("free");
    expect(aliases[0]?.title).toContain("$0.00");
    expect(aliases[0]?.title).not.toContain("费用未知");
    const body = renderMember(ctx, state, "ext:free", control);
    expect(body.text).toContain("总计 150 tok · $0.00");
    expect(body.text).not.toContain("费用未知");
  });

  it("renders fully unpriced usage as unknown and never invents a zero", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push({
        kind: "external", role: "worker", member_id: "ext:unknown", label: "unknown", state: "idle",
        state_at: at, updated_at: at, logs: [], model_alias: "unknown/model",
        usage: { input_tokens: 100, output_tokens: 50 },
        usage_by_model: [usageRow("unknown/model", false)],
      });
    });
    const { snap, raw } = await project(board);
    expect(raw.totals).not.toHaveProperty("cost_usd");
    expect(raw.totals).toMatchObject({ total_tokens: 150, cost_partial: true, share_basis: "tokens" });
    expect(raw.totals?.by_model?.[0]).not.toHaveProperty("cost_usd");
    expect(snap.totals).not.toHaveProperty("cost_usd");
    expect(snap.totals).toMatchObject({ total_tokens: 150, cost_partial: true, share_basis: "tokens" });
    const row = snap.totals?.by_model?.[0];
    expect(row).toMatchObject({ alias: "unknown/model", total_tokens: 150, cost_partial: true });
    expect(row).not.toHaveProperty("cost_usd");
    const node = snap.nodes.find(item => item.id === "ext:unknown");
    expect(node?.cost_partial).toBe(true);
    expect(node?.cost_usd).toBeUndefined();

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "已知费用（部分）")).toBe("—");
    expect(metric(panel, "估算费用")).toBeUndefined();
    expect(panel.text).toContain("按 Token 占比 · 1 个模型");
    expectCostSourceDisclosure(panel);
    expect(panel.text).toContain(partialShareNote);
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.textContent).toBe("unknown/model · 费用未完整报告");
    expect(aliases[0]?.title).toContain("费用未知");
    expect(aliases[0]?.title).not.toContain("$0.00");
    expect(panel.text).not.toContain("$0.00");
    const body = renderMember(ctx, state, "ext:unknown", control);
    expect(body.text).toContain("总计 150 tok · 费用未知");
    expect(body.text).not.toContain("$0.00");
  });

  it("distinguishes a free model from an unknown one in mixed usage", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push({
        kind: "external", role: "worker", member_id: "ext:mixed", label: "mixed", state: "idle",
        state_at: at, updated_at: at, logs: [], model_alias: "mixed",
        usage: { input_tokens: 200, output_tokens: 100 },
        usage_by_model: [usageRow("free", true, 0), usageRow("unknown", false)],
      });
    });
    const stored = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    const storedMixed = stored?.members.find(member => member.member_id === "ext:mixed");
    expect(storedMixed?.cost_usd).toBeUndefined();
    expect(storedMixed?.usage_by_model?.[0]?.cost_usd).toBe(0);
    expect(storedMixed?.usage_by_model?.[1]?.cost_usd).toBeUndefined();

    const { snap, raw } = await project(board);
    expect(raw.totals).toMatchObject({ total_tokens: 300, cost_usd: 0, cost_partial: true, share_basis: "tokens" });
    expect(snap.totals).toMatchObject({ total_tokens: 300, cost_usd: 0, cost_partial: true, share_basis: "tokens" });
    const freeRow = snap.totals?.by_model?.find(item => item.alias === "free");
    const unknownRow = snap.totals?.by_model?.find(item => item.alias === "unknown");
    expect(freeRow).toMatchObject({ total_tokens: 150, cost_usd: 0 });
    expect(freeRow).not.toHaveProperty("cost_partial");
    expect(unknownRow).toMatchObject({ total_tokens: 150, cost_partial: true });
    expect(unknownRow).not.toHaveProperty("cost_usd");
    const node = snap.nodes.find(item => item.id === "ext:mixed");
    expect(node?.cost_partial).toBe(true);
    expect(node?.cost_usd).toBeUndefined();

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "已知费用（部分）")).toBe("$0.00");
    expect(panel.text).toContain(partialShareNote);
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(2);
    const freeAlias = aliases.find(alias => alias.textContent?.startsWith("free"));
    const unknownAlias = aliases.find(alias => alias.textContent?.startsWith("unknown"));
    expect(freeAlias?.textContent).toBe("free");
    expect(freeAlias?.title).toContain("$0.00");
    expect(freeAlias?.title).not.toContain("费用未知");
    expect(freeAlias?.title).not.toContain("部分");
    expect(unknownAlias?.textContent).toBe("unknown · 费用未完整报告");
    expect(unknownAlias?.title).toContain("费用未知");
    expect(unknownAlias?.title).not.toContain("$0.00");
    const body = renderMember(ctx, state, "ext:mixed", control);
    expect(body.text).toContain("总计 300 tok · 费用未知");
    expect(body.text).not.toContain("$0.00");
  });

  it("keeps a known zero cost when priced and unpriced members share one model alias", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push(
        {
          kind: "external", role: "worker", member_id: "ext:shared-free", label: "shared-free", state: "idle",
          state_at: at, updated_at: at, logs: [], model_alias: "shared",
          usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 0,
          usage_by_model: [usageRow("shared", true, 0)],
        },
        {
          kind: "external", role: "worker", member_id: "ext:shared-unknown", label: "shared-unknown", state: "idle",
          state_at: at, updated_at: at, logs: [], model_alias: "shared",
          usage: { input_tokens: 100, output_tokens: 50 },
          usage_by_model: [usageRow("shared", false)],
        },
      );
    });
    const { snap, raw } = await project(board);
    expect(raw.totals).toMatchObject({ total_tokens: 300, cost_usd: 0, cost_partial: true, share_basis: "tokens" });
    expect(snap.totals).toMatchObject({ total_tokens: 300, cost_usd: 0, cost_partial: true, share_basis: "tokens" });
    expect(snap.totals?.by_model).toHaveLength(1);
    expect(snap.totals?.by_model?.[0]).toMatchObject({ alias: "shared", total_tokens: 300, cost_usd: 0, cost_partial: true });
    const freeNode = snap.nodes.find(item => item.id === "ext:shared-free");
    const unknownNode = snap.nodes.find(item => item.id === "ext:shared-unknown");
    expect(freeNode).toMatchObject({ cost_usd: 0 });
    expect(freeNode).not.toHaveProperty("cost_partial");
    expect(unknownNode?.cost_partial).toBe(true);
    expect(unknownNode).not.toHaveProperty("cost_usd");

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "已知费用（部分）")).toBe("$0.00");
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.textContent).toBe("shared · 费用未完整报告");
    expect(aliases[0]?.title).toContain("$0.00");
    expect(aliases[0]?.title).not.toContain("费用未知");
    expect(aliases[0]?.title).toContain("部分");
    expect(panel.text).toContain(partialShareNote);
    // Collapsing the model list must keep the partial title from reading as a complete USD amount.
    const toggle = descendants(panel).find(node => node.className.split(" ").includes("stats-model-toggle"));
    expect(toggle).toBeDefined();
    toggle!.fire("click");
    const collapsed = modelAliases(panel);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.title).toContain("部分");
  });

  it("does not turn a row-only positive cost into a zero total", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push({
        kind: "external", role: "worker", member_id: "ext:rows-paid", label: "rows-paid", state: "idle",
        state_at: at, updated_at: at, logs: [], model_alias: "rows-paid",
        usage: { input_tokens: 100, output_tokens: 50 },
        usage_by_model: [usageRow("rows-paid", true, 2)],
      });
    });
    const { snap, raw } = await project(board);
    expect(raw.totals).not.toHaveProperty("cost_usd");
    expect(raw.totals).toMatchObject({ total_tokens: 150, share_basis: "tokens" });
    expect(snap.totals).not.toHaveProperty("cost_usd");
    expect(snap.totals).toMatchObject({ total_tokens: 150, share_basis: "tokens" });
    expect(snap.totals?.by_model).toHaveLength(1);
    expect(snap.totals?.by_model?.[0]).toMatchObject({ alias: "rows-paid", total_tokens: 150, cost_usd: 2 });
    expect(snap.totals?.by_model?.[0]).not.toHaveProperty("cost_partial");
    expect(snap.nodes.find(item => item.id === "ext:rows-paid")).not.toHaveProperty("cost_usd");

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "已知费用（部分）")).toBeUndefined();
    expect(metric(panel, "估算费用")).toBe("—");
    expect(panel.text).not.toContain("$0.00");
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.title).toContain("$2.00");
    const body = renderMember(ctx, state, "ext:rows-paid", control);
    expect(body.text).toContain("总计 150 tok · 费用未知");
    expect(body.text).not.toContain("$0.00");
  });

  it("marks a member subtotal partial and switches to token shares when another member only has priced rows", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push(
        {
          kind: "external", role: "worker", member_id: "ext:reported", label: "reported", state: "idle",
          state_at: at, updated_at: at, logs: [], model_alias: "reported-model",
          usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 1,
          usage_by_model: [usageRow("reported-model", true, 1)],
        },
        {
          kind: "external", role: "worker", member_id: "ext:rows-only", label: "rows-only", state: "idle",
          state_at: at, updated_at: at, logs: [], model_alias: "rows-only-model",
          usage: { input_tokens: 100, output_tokens: 50 },
          usage_by_model: [usageRow("rows-only-model", true, 2)],
        },
      );
    });
    const { snap, raw } = await project(board);
    expect(raw.totals).toMatchObject({ total_tokens: 300, cost_usd: 1, cost_partial: true, share_basis: "tokens" });
    expect(snap.totals).toMatchObject({ total_tokens: 300, cost_usd: 1, cost_partial: true, share_basis: "tokens" });
    expect(raw.totals?.by_model).toHaveLength(2);
    expect(snap.totals?.by_model).toHaveLength(2);
    expect(raw.totals?.by_model?.find(row => row.alias === "reported-model"))
      .toMatchObject({ total_tokens: 150, cost_usd: 1, share_pct: 50 });
    expect(raw.totals?.by_model?.find(row => row.alias === "rows-only-model"))
      .toMatchObject({ total_tokens: 150, cost_usd: 2, share_pct: 50 });
    expect(snap.totals?.by_model?.find(row => row.alias === "reported-model"))
      .toMatchObject({ total_tokens: 150, cost_usd: 1, share_pct: 50 });
    expect(snap.totals?.by_model?.find(row => row.alias === "rows-only-model"))
      .toMatchObject({ total_tokens: 150, cost_usd: 2, share_pct: 50 });
    expect(snap.nodes.find(item => item.id === "ext:reported")).toMatchObject({ cost_usd: 1 });
    expect(snap.nodes.find(item => item.id === "ext:reported")).not.toHaveProperty("cost_partial");
    expect(snap.nodes.find(item => item.id === "ext:rows-only")).not.toHaveProperty("cost_usd");

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "已知费用（部分）")).toBe("$1.00");
    expect(metric(panel, "估算费用")).toBeUndefined();
    expect(panel.text).toContain("按 Token 占比 · 2 个模型");
    expect(panel.text).toContain(partialShareNote);
    expect(panel.text).not.toContain("按费用占比");
    expect(modelPercents(panel)).toEqual(["50%", "50%"]);
    expect(panel.text).not.toContain("100%");
    expect(panel.text).not.toContain("200%");
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(2);
    expect(aliases.find(alias => alias.textContent?.startsWith("reported-model"))?.title).toContain("$1.00");
    expect(aliases.find(alias => alias.textContent?.startsWith("reported-model"))?.title).not.toContain("部分");
    expect(aliases.find(alias => alias.textContent?.startsWith("rows-only-model"))?.title).toContain("$2.00");
  });

  it("does not turn an empty pending request into an explicit zero", async () => {
    const at = new Date().toISOString();
    await updateBoardActivity(board, doc => {
      doc.members.push({
        kind: "external", role: "worker", member_id: "ext:pending", label: "pending", state: "idle",
        state_at: at, updated_at: at, logs: [], model_alias: "pending/model",
        usage: { input_tokens: 0, output_tokens: 0 },
        usage_by_model: [{
          model_alias: "pending/model", protocol: "openai-completions", requests: 1,
          input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
          total_tokens: 0, priced: true,
        }],
      });
    });
    const { snap, raw } = await project(board);
    expect(raw.totals).not.toHaveProperty("cost_usd");
    expect(raw.totals).toMatchObject({ total_tokens: 0, cost_partial: true, share_basis: "tokens" });
    expect(raw.totals?.by_model?.[0]).not.toHaveProperty("cost_usd");
    expect(raw.totals?.by_model?.[0]).toMatchObject({ alias: "pending/model", total_tokens: 0, cost_partial: true });
    expect(snap.totals).not.toHaveProperty("cost_usd");
    expect(snap.totals).toMatchObject({ total_tokens: 0, cost_partial: true, share_basis: "tokens" });
    const row = snap.totals?.by_model?.[0];
    expect(row).toMatchObject({ alias: "pending/model", total_tokens: 0, cost_partial: true });
    expect(row).not.toHaveProperty("cost_usd");
    const node = snap.nodes.find(item => item.id === "ext:pending");
    expect(node?.cost_partial).toBe(true);
    expect(node).not.toHaveProperty("cost_usd");

    const { ctx, state, control } = mount();
    state.snapshot = snap;
    state.boardId = snap.board_id;
    const panel = openStats(ctx, control);
    expect(metric(panel, "已知费用（部分）")).toBe("—");
    expect(panel.text).not.toContain("$0.00");
    expect(panel.text).toContain("pending/model · 费用未完整报告");
    const aliases = modelAliases(panel);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.title).toContain("费用未知");
    const body = renderMember(ctx, state, "ext:pending", control);
    expect(body.text).toContain("总计 0 tok · 费用未知");
    expect(body.text).not.toContain("$0.00");
  });
});
