import { t } from "./i18n/index.js";
import { applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { type ViewContext, type ThemeMode, type ArtifactPathCopyMode, readArtifactPathCopyMode, store, ARTIFACT_PATH_COPY_MODE_KEY, SURFACE_STYLE_KEY, THEME_KEY } from "./view-context.js";
import { refreshReaderCopy } from "./reading-mode.js";
import { LiquidGlassEngine, type UiSurfaceStyle } from "./liquid-glass.js";
import { setText } from "./view-utils.js";
import { boardDraftKey } from "./draft-stash.js";
import { SurfaceStyleCalibration } from "./surface-style-sync.js";
import { payloadOf, readRecord } from "./snapshot-reader.js";
import {
  notifyManualWorktreeChanged,
  watchManualWorktreePreference,
  writeManualWorktreePreference,
} from "./worktree-preference.js";

type ThemeSource = "host" | "lock" | "luminance" | "scheme";

export function createAppearanceView(ctx: ViewContext) {
  const { state, elements, callServerTool, showToast } = ctx;

  const systemScheme = matchMedia("(prefers-color-scheme: dark)");
  let hostContext: McpUiHostContext | undefined;
  let appliedVariables = new Set<string>();
  let themeMutationObserver: MutationObserver | null = null;
  const { manualWorktreeToggle, artifactPathCopyMode } = elements;
  let stopManualWorktreeWatch: (() => void) | null = null;

  /** Resolve CSS colors with the browser; compute WCAG relative luminance from one pixel. */
  function backgroundTheme(color: string | undefined): "light" | "dark" | undefined {
    if (!color || !CSS.supports("color", color)) return undefined;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return undefined;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = ctx.getImageData(0, 0, 1, 1).data;
    if (alpha === undefined || alpha < 200 || red === undefined || green === undefined || blue === undefined) return undefined;
    const linear = (byte: number) => { const c = byte / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue) < 0.179 ? "dark" : "light";
  }

  function resolveTheme(): { theme: "light" | "dark"; source: ThemeSource } {
    const root = document.documentElement;
    const variables = hostContext?.styles?.variables as Record<string, string | undefined> | undefined;
    const mode = state.themeMode;
    let source: ThemeSource = "scheme";
    let theme: "light" | "dark" = systemScheme.matches ? "dark" : "light";
    if (mode !== "host") {
      return { theme: mode, source: "lock" };
    }
    const inferred = backgroundTheme(variables?.["--color-background-primary"])
      ?? backgroundTheme(variables?.["--vscode-editor-background"])
      ?? backgroundTheme(variables?.["--background"])
      ?? backgroundTheme(variables?.["--content"])
      ?? backgroundTheme(variables?.["--sidebar"]);
    if (inferred) {
      return { theme: inferred, source: "luminance" };
    }
    if (hostContext?.theme === "light" || hostContext?.theme === "dark") {
      return { theme: hostContext.theme, source: "host" };
    }
    const body = document.body;
    const kind = body?.dataset?.vscodeThemeKind ?? root?.dataset?.vscodeThemeKind ?? "";
    const isDomLight = kind === "vscode-light"
      || kind === "vscode-high-contrast-light"
      || body?.classList?.contains("vscode-light")
      || root?.classList?.contains("vscode-light")
      || root?.classList?.contains("theme-light")
      || root?.classList?.contains("light");
    const isDomDark = kind === "vscode-dark"
      || kind === "vscode-high-contrast"
      || body?.classList?.contains("vscode-dark")
      || root?.classList?.contains("vscode-dark")
      || root?.classList?.contains("theme-dark")
      || root?.classList?.contains("dark");
    let domTheme: "light" | "dark" | undefined = isDomLight ? "light" : isDomDark ? "dark" : undefined;
    if (!domTheme && typeof getComputedStyle === "function") {
      const cs = getComputedStyle(root);
      domTheme = backgroundTheme(cs?.getPropertyValue?.("--color-background-primary")?.trim())
        ?? backgroundTheme(cs?.getPropertyValue?.("--vscode-editor-background")?.trim())
        ?? backgroundTheme(cs?.getPropertyValue?.("--background")?.trim())
        ?? backgroundTheme(cs?.getPropertyValue?.("--content")?.trim())
        ?? backgroundTheme(cs?.getPropertyValue?.("--sidebar")?.trim());
    }
    if (domTheme) {
      theme = domTheme; source = "host";
    }
    return { theme, source };
  }

  function applyTheme(): void {
    const root = document.documentElement;
    const variables = hostContext?.styles?.variables;
    const mode = state.themeMode;
    const { theme, source } = resolveTheme();
    for (const key of appliedVariables) root.style.removeProperty(key);
    appliedVariables = new Set();
    if (mode === "host" && variables) {
      applyHostStyleVariables(variables, root);
      const nextApplied = new Set<string>();
      for (const [key, value] of Object.entries(variables as Record<string, string | undefined>)) {
        if (!key.startsWith("--") || typeof value !== "string") continue;
        root.style.setProperty(key, value);
        nextApplied.add(key);
      }
      appliedVariables = nextApplied;
    }
    applyDocumentTheme(theme);
    root.dataset.themeSource = source;
    elements.theme.dataset.themeMode = mode;
    syncThemeButton();
    themeMutationObserver?.takeRecords();
  }

  function syncThemeButton(): void {
    const mode = state.themeMode;
    const name = mode === "host" ? t("settings.followHost") : mode === "dark" ? t("settings.theme.darkLocked") : t("settings.theme.lightLocked");
    elements.theme.title = t("settings.theme.cycle", { mode: name });
    elements.theme.setAttribute("aria-label", elements.theme.title);
  }

  function setHostContext(context: McpUiHostContext | undefined): void {
    hostContext = context;
    const insets = context?.safeAreaInsets;
    for (const edge of ["top", "right", "bottom", "left"] as const) {
      const value = insets?.[edge];
      document.documentElement.style.setProperty("--safe-" + edge, typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) + "px" : "0px");
    }
    applyTheme();
  }

  function onThemeChange(theme: "light" | "dark", cssVariables?: Record<string, string>): void {
    if (cssVariables !== undefined) {
      hostContext = {
        ...(hostContext ?? {}),
        theme,
        styles: {
          ...(hostContext?.styles ?? {}),
          variables: cssVariables as unknown as NonNullable<NonNullable<McpUiHostContext["styles"]>["variables"]>,
        },
      };
    } else {
      const prevStyles = hostContext?.styles;
      hostContext = {
        ...(hostContext ?? {}),
        theme,
        ...(prevStyles ? { styles: { ...prevStyles, variables: undefined } } : {}),
      };
    }
    applyTheme();
  }

  function syncThemeSettingsUi(): void {
    const { theme, source } = resolveTheme();
    for (const button of elements.themeModeButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === state.themeMode));
    }
    const sourceLabels: Record<ThemeSource, string> = {
      host: t("settings.theme.sourceHost"),
      luminance: t("settings.theme.sourceLuminance"),
      scheme: t("settings.theme.sourceScheme"),
      lock: t("settings.theme.sourceLock"),
    };
    setText(elements.themeDetectStatus, t("settings.theme.effective", { theme: t(theme === "dark" ? "settings.theme.dark" : "settings.theme.light"), source: sourceLabels[source] }));
    elements.crewCompactMode.value = state.crewCompactOverride === null ? "auto" : String(state.crewCompactOverride);
    elements.crewCompactReset.hidden = state.crewCompactOverride === null;
    syncManualWorktreeUi();
    state.liquidGlass?.syncPill(elements.themeModeSwitch);
  }

  function applyArtifactPathCopyMode(mode: ArtifactPathCopyMode): void {
    state.artifactPathCopyMode = mode;
    artifactPathCopyMode.value = mode;
    elements.drawerPanel.querySelectorAll<HTMLElement>(".artifact-path").forEach(refreshReaderCopy);
  }

  function onArtifactPathCopyChange(): void {
    const mode = artifactPathCopyMode.value;
    if (mode !== "relative" && mode !== "absolute") return;
    applyArtifactPathCopyMode(mode);
    store(ARTIFACT_PATH_COPY_MODE_KEY, mode);
  }

  function onArtifactPathCopyStorage(event: StorageEvent): void {
    if (event.key === null || event.key === ARTIFACT_PATH_COPY_MODE_KEY) {
      applyArtifactPathCopyMode(readArtifactPathCopyMode());
    }
  }

  function syncManualWorktreeUi(): void {
    manualWorktreeToggle.checked = state.showManualWorktreeMerge === true;
  }

  /**
   * Apply and (when the change came from this page) persist the local preference.
   * Denied or unavailable storage degrades to an in-memory choice for this session,
   * and a real change notifies the coordinator so an open task drawer hides or shows
   * the optional manual Worktree toolbar immediately.
   */
  function applyManualWorktreePreference(enabled: boolean, persist: boolean): void {
    const next = enabled === true;
    const changed = state.showManualWorktreeMerge !== next;
    state.showManualWorktreeMerge = next;
    syncManualWorktreeUi();
    if (persist) {
      if (writeManualWorktreePreference(next)) {
        showToast(next ? t("settings.worktree.shown") : t("settings.worktree.hidden"), "ok");
      } else {
        showToast(t("settings.worktree.sessionOnly"), "info");
      }
    }
    // Cross-window changes are already dispatched by the storage watcher.
    if (persist && changed) notifyManualWorktreeChanged();
  }

  function mountSettingsGlass(engine: LiquidGlassEngine): MutationObserver {
    const mount = (dialog: HTMLDialogElement) => {
      dialog.classList.add("lg-glass", "lg-glass-regular", "lg-refract");
      engine.attachRefraction(dialog);
    };
    const avatarDialog = elements.avatarSettings.querySelector<HTMLDialogElement>("#avatar-pack-delete-confirm");
    if (avatarDialog) mount(avatarDialog);

    // Web settings creates its native confirmation dialog on demand. Only watch
    // that settings panel; the reading surface itself is not another glass layer.
    const webDialogSelector = "dialog.web-settings-confirm";
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue;
          if (node instanceof HTMLDialogElement && node.matches(webDialogSelector)) engine.detachRefraction(node);
          for (const dialog of node.querySelectorAll<HTMLDialogElement>(webDialogSelector)) engine.detachRefraction(dialog);
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element) || !elements.webSettings.contains(node)) continue;
          if (node instanceof HTMLDialogElement && node.matches(webDialogSelector)) mount(node);
          for (const dialog of node.querySelectorAll<HTMLDialogElement>(webDialogSelector)) mount(dialog);
        }
      }
    });
    observer.observe(elements.webSettings, { childList: true, subtree: true });
    return observer;
  }

  function describeSurfaceStatus(style: UiSurfaceStyle): string {
    const deg = state.liquidGlass?.getDegradationState();
    const base = style === "solid_minimal" ? t("settings.appearance.solidStatus") : t("settings.appearance.liquidGlass");
    if (!deg || style === "solid_minimal") return t("settings.appearance.active", { style: base });
    const notes: string[] = [];
    notes.push(deg.refractionEnabled ? t("settings.appearance.refractionReady") : t("settings.appearance.cssFallback"));
    if (deg.motionAttr === "reduced") notes.push(t("settings.appearance.reducedMotion"));
    if (deg.transparencyAttr === "reduced") notes.push(t("settings.appearance.reducedTransparency"));
    if (deg.contrastAttr === "high") notes.push(t("settings.appearance.highContrast"));
    return t("settings.appearance.activeWithNotes", { style: base, notes: notes.join(" / ") });
  }

  function applySurfaceStyle(style: UiSurfaceStyle, persist = false): void {
    state.surfaceStyle = style;
    store(SURFACE_STYLE_KEY, style);
    for (const button of elements.appearanceButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.surfaceStyle === style));
    }
    state.liquidGlass?.setSurface(style);
    state.liquidGlass?.syncAllPills();
    setText(elements.appearanceStatus, describeSurfaceStatus(style));
    if (persist && state.token) {
      void callServerTool("team_ui_runtime_policy_save", {
        view_token: state.token,
        scope: "global",
        patch: { uiThemeStyle: style },
      }).then((result) => {
        if (result.isError) {
          showToast(t("settings.appearance.saveFailed"), "error");
        } else {
          showToast(style === "solid_minimal" ? t("settings.appearance.solidSaved") : t("settings.appearance.glassSaved"), "ok");
        }
      }).catch(() => {
        showToast(t("settings.appearance.saveFailed"), "error");
      });
    }
  }

  // The stored style only guards the first frame; the backend's effective style is
  // authoritative once a board is installed. An explicit local choice always wins.
  const surfaceCalibration = new SurfaceStyleCalibration(state.surfaceStyle, (style) => applySurfaceStyle(style, false));

  async function calibrateSurfaceStyle(): Promise<void> {
    const request = surfaceCalibration.begin(boardDraftKey(state.workspaceRoot, state.boardId));
    if (!request) return;
    const token = state.token;
    if (!token) {
      surfaceCalibration.abort(request);
      return;
    }
    try {
      const result = await callServerTool("team_ui_runtime_policy_get", { view_token: token, scope: "global" });
      if (state.destroyed) return;
      const payload = payloadOf(result);
      if (result.isError || !payload) {
        surfaceCalibration.abort(request);
        return;
      }
      // Another board install superseded this reply; the newer install re-calibrates.
      if (boardDraftKey(state.workspaceRoot, state.boardId) !== request.key) {
        surfaceCalibration.abort(request);
        return;
      }
      surfaceCalibration.accept(request, readRecord(payload.effective)?.uiThemeStyle);
    } catch {
      surfaceCalibration.abort(request);
    }
  }

  state.liquidGlass = new LiquidGlassEngine(state.surfaceStyle, () => {
    setText(elements.appearanceStatus, describeSurfaceStatus(state.surfaceStyle));
  });
  const settingsGlassObserver = mountSettingsGlass(state.liquidGlass);
  state.liquidGlass.attachSegmentedPill(elements.viewModeGroup);
  state.liquidGlass.attachSegmentedPill(elements.memberTabsGroup);
  state.liquidGlass.attachSegmentedPill(elements.appearanceSwitch);
  state.liquidGlass.attachSegmentedPill(elements.themeModeSwitch);
  applySurfaceStyle(state.surfaceStyle, false);
  syncManualWorktreeUi();
  manualWorktreeToggle.addEventListener("change", () => {
    applyManualWorktreePreference(manualWorktreeToggle.checked === true, true);
  });
  artifactPathCopyMode.value = state.artifactPathCopyMode;
  artifactPathCopyMode.addEventListener("change", onArtifactPathCopyChange);
  window.addEventListener("storage", onArtifactPathCopyStorage);
  stopManualWorktreeWatch = watchManualWorktreePreference((enabled) => {
    if (state.destroyed) return;
    applyManualWorktreePreference(enabled, false);
  });

  elements.theme.addEventListener("click", () => {
    const current = resolveTheme().theme;
    state.themeMode = current === "dark" ? "light" : "dark";
    store(THEME_KEY, state.themeMode);
    applyTheme();
    syncThemeSettingsUi();
  });
  for (const button of elements.themeModeButtons) {
    button.addEventListener("click", () => {
      const choice = button.dataset.themeChoice as ThemeMode;
      if (choice !== "light" && choice !== "dark" && choice !== "host") return;
      state.themeMode = choice;
      store(THEME_KEY, choice);
      applyTheme();
      syncThemeSettingsUi();
    });
  }

  for (const button of elements.appearanceButtons) {
    button.addEventListener("click", () => {
      const next: UiSurfaceStyle = button.dataset.surfaceStyle === "solid_minimal" ? "solid_minimal" : "liquid_glass";
      if (next !== state.surfaceStyle) {
        surfaceCalibration.noteUserChoice(next);
        applySurfaceStyle(next, true);
      }
    });
  }

  syncThemeSettingsUi();

  systemScheme.addEventListener("change", applyTheme);
  if (typeof MutationObserver === "function") {
    let syncingTheme = false;
    themeMutationObserver = new MutationObserver(() => {
      if (syncingTheme || state.themeMode !== "host") return;
      const next = resolveTheme();
      if (next.theme === document.documentElement.dataset.theme && next.source === document.documentElement.dataset.themeSource) {
        return;
      }
      syncingTheme = true;
      try {
        applyTheme();
      } finally {
        themeMutationObserver?.takeRecords();
        syncingTheme = false;
      }
    });
    const themeAttrFilter = ["class", "style", "data-vscode-theme-kind"];
    themeMutationObserver.observe(document.documentElement, { attributes: true, attributeFilter: themeAttrFilter });
    if (document.body) {
      themeMutationObserver.observe(document.body, { attributes: true, attributeFilter: themeAttrFilter });
    }
  }

  const disposeGlass = () => {
    settingsGlassObserver.disconnect();
    state.liquidGlass?.dispose();
    state.liquidGlass = null;
  };
  window.addEventListener("beforeunload", disposeGlass, { once: true });

  function disposeAppearance(): void {
    disposeGlass();
    stopManualWorktreeWatch?.();
    stopManualWorktreeWatch = null;
    artifactPathCopyMode.removeEventListener("change", onArtifactPathCopyChange);
    window.removeEventListener("storage", onArtifactPathCopyStorage);
    systemScheme.removeEventListener("change", applyTheme);
    themeMutationObserver?.disconnect();
    themeMutationObserver = null;
  }

  function refreshAppearanceLocale(): void {
    syncThemeButton();
    syncThemeSettingsUi();
    setText(elements.appearanceStatus, describeSurfaceStatus(state.surfaceStyle));
  }

  return { refreshAppearanceLocale, setHostContext, onThemeChange, syncThemeSettingsUi, applySurfaceStyle, calibrateSurfaceStyle, disposeAppearance };
}
