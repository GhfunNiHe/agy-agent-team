import assert from "node:assert/strict";
import { setSmokeLocale, smokeCopy, smokeLocale } from "./smoke-zip-import-fixture.mjs";
import { withReadingFixture } from "./reading-smoke-fixture.mjs";

await withReadingFixture(async ({ frame, wait, visible, setView, set, click, key, focus, cdp, shot, ids, expected,
  writeActivity, mutateTask, armDiff, diffStarted, releaseDiff, theme, assertNoSecrets }) => {
  if (smokeLocale) {
    await click("#settings-btn");
    await click("#settings-tab-appearance");
    await setSmokeLocale({ frame, set, wait });
    await click("#settings-back");
    await wait(() => visible("#board"), "board after language change");
  }
  const copy = await smokeCopy(frame);
  const task = id => `.task-card[data-task-id="${id}"] .task-main`;
  const settled = (shell, expanded) => wait(() => frame((selector, full) => {
    const el = $(selector);
    return shown(el) && !el.classList.contains("is-animating") && el.classList.contains("is-reading-expanded") === full
      && el.querySelector(".reading-toggle").getAttribute("aria-expanded") === String(full);
  }, shell, expanded), `${shell} expanded=${expanded}`);
  const close = async shell => {
    await key("Escape");
    await wait(() => frame(selector => $(selector).hidden && !$("#app").inert, shell), `close ${shell}`);
  };
  const resize = async width => {
    await setView(width, 760);
    // The frame can change width before ResizeObserver has updated the panel layout.
    await wait(() => frame(w => d.defaultView.innerWidth === w && d.defaultView.innerHeight === 760
      && $("#app").dataset.width === (w < 480 ? "tight" : w < 760 ? "narrow" : "wide"), width), `width ${width}`);
  };
  const checkStage = async docked => {
    await wait(() => visible(".attention-banner"), "attention visible");
    const geometry = await frame(() => {
      const banner = $(".attention-banner").getBoundingClientRect();
      const cards = [$(".panel-top"), $(".panel-bottom")].map(n => n.getBoundingClientRect());
      const actions = [...d.querySelectorAll(".attention-actions button")].filter(shown).map(n => n.getBoundingClientRect());
      return { docked: $("#app").classList.contains("has-drawer"), width: d.defaultView.innerWidth,
        delta: Math.max(...cards.flatMap(r => [Math.abs(r.left - banner.left), Math.abs(r.right - banner.right)])),
        excess: banner.right - $("#view-main").getBoundingClientRect().right,
        fits: actions.length > 0 && actions.every(r => r.left >= banner.left && r.right <= banner.right) };
    });
    console.log("Stage", geometry);
    assert.equal(geometry.docked, docked);
    assert(geometry.fits && geometry.delta <= 1 && geometry.excess <= 0, "banner and actions stay within the stage");
  };
  const checkExpanded = async shell => {
    await settled(shell, true);
    assert(await frame((selector, restoreLabel) => {
      const el = $(selector), win = d.defaultView, b = el.getBoundingClientRect();
      const inset = win.innerWidth <= 680 ? 0 : 14;
      return $("#app").inert && $("#app").classList.contains("reading-locked") && shown($("#scrim"))
        && el.getAttribute("aria-modal") === "true" && el.querySelector(".reading-toggle").getAttribute("aria-label") === restoreLabel
        && !win.getComputedStyle(el).backdropFilter.includes("url(")
        && [b.left, b.top, win.innerWidth - b.right, win.innerHeight - b.bottom].every(x => Math.abs(x - inset) <= 1);
    }, shell, copy("readingMode.updateReadingToggle.label")), `full-screen geometry, focus isolation and CSS glass on ${shell}`);
  };
  // Programmatic click preserves the active text control, as the pointer handler does.
  const toggle = shell => frame(selector => {
    const button = $(selector).querySelector(".reading-toggle");
    button.dispatchEvent(new d.defaultView.PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    button.click();
    return $(selector).getAnimations().map(a => a.effect.getTiming().duration);
  }, shell);

  await resize(1100);
  await checkStage(false);
  await click(task(ids.retry));
  await settled("#drawer", false);
  await wait(() => visible(".retry-model-box"), "retry form");
  for (const width of [1100, 760, 360]) {
    await resize(width);
    if (width >= 760) await checkStage(true);
    assert(await frame(() => {
      const form = $(".retry-model-box"), box = form.getBoundingClientRect();
      const controls = [...form.querySelectorAll("select, input, button")];
      return controls.length === 4 && form.scrollWidth <= form.clientWidth + 1 && controls.every(el => {
        const r = el.getBoundingClientRect();
        return shown(el) && r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom;
      });
    }), `retry controls at ${width}px`);
  }
  await resize(1100);
  await set(".retry-model-box select:first-child", "fixture-b");
  await set(".retry-model-box select:last-child", "fork");
  await set(".retry-model-box input", "保留纠偏草稿");
  await frame(() => d.activeElement.setSelectionRange(1, 4));
  const retryState = () => frame(() => [...d.querySelectorAll(".retry-model-box [data-draft-key]")].map(n => n.value)
    .concat(d.activeElement.matches(".retry-model-box input"), d.activeElement.selectionStart, d.activeElement.selectionEnd));
  const draft = ["fixture-b", "fork", "保留纠偏草稿", true, 1, 4];
  await mutateTask(ids.retry, { subject: "重试控件轮询刷新" });
  await wait(() => frame(() => $("#drawer .detail-name")?.textContent.includes("重试控件轮询刷新")), "updated retry task");
  assert.deepEqual(await retryState(), draft);
  assert((await toggle("#drawer")).includes(260), "FLIP started");
  await checkExpanded("#drawer");
  assert.deepEqual(await retryState(), draft);
  await key("Escape");
  await settled("#drawer", false);
  assert.deepEqual(await retryState(), draft);
  await close("#drawer");
  console.log("Retry form, refresh, FLIP, Escape and focus OK");

  await click(task(ids.rich));
  await settled("#drawer", false);
  await wait(() => visible(".diff-file-select"), "compact summary");
  assert(await frame(expected => {
    const preview = $(".task-output.task-preview");
    return shown(preview) && preview.textContent.includes(expected.authorLine) && preview.scrollHeight > preview.clientHeight
      && !shown($(".task-output.task-full")) && !shown($(".task-tabs")) && !shown($(".task-description"))
      && $(".task-verdict.task-preview").textContent.trim() === expected.review2 && shown($(".task-verify-status"))
      && d.querySelectorAll(".diff-file-select").length === 2 && !$(".diff-line, .diff-file-card");
  }, expected), "compact preview, review verdict, verification and file overview");
  await shot("task-sidebar");
  await click(".task-read-all");
  await checkExpanded("#drawer");
  const docs = await frame(() => {
    const text = $(".task-description"), code = text.querySelector("pre code");
    const style = d.defaultView.getComputedStyle(code), p = d.defaultView.getComputedStyle(text.querySelector("p"));
    return { missing: ["h1", "h2", "ul", "ol", "blockquote", ".tr-inline-code", "pre code", ".md-copy-btn"].filter(q => !shown(text.querySelector(q))),
      tail: text.textContent.slice(-240), injected: !!text.querySelector("a, img, script"),
      author: $(".task-output.task-full").textContent.slice(-48), verify: $(".task-verification")?.textContent,
      rounds: [...d.querySelectorAll(".task-round-verdict")].map(row => row.textContent.slice(-42)),
      size: style.fontSize, liga: style.fontVariantLigatures, numeric: style.fontVariantNumeric,
      leading: parseFloat(p.lineHeight) / parseFloat(p.fontSize) };
  });
  assert.deepEqual(docs.missing, []);
  assert(docs.tail.includes("READING-DESCRIPTION-END") && docs.tail.includes("<img src=x"), docs.tail);
  assert.equal(docs.injected, false);
  assert(docs.author.includes("AUTHOR-END"), docs.author);
  assert(docs.verify?.includes(expected.verifyLine), JSON.stringify(docs));
  assert.match(docs.verify, /^verify_cmd passed [(]exit 0, [0-9]+ms[)]/u);
  assert(await frame(line => $(".task-verification pre code")?.textContent.includes(line), expected.verifyLine));
  assert.deepEqual(docs.rounds.map(line => line.match(/REVIEW-[A-Z]+-END/u)?.[0]), ["REVIEW-ONE-END", "REVIEW-TWO-END"]);
  assert.deepEqual([docs.size, docs.liga, docs.numeric], ["12.5px", "none", "tabular-nums"]);
  assert(Math.abs(docs.leading - 1.65) < 0.01);
  await shot("task-documents");
  assert(await focus(".task-tab:first-child"));
  await key("ArrowRight");
  await wait(() => visible(".diff-line-code"), "Diff tab");
  assert(await frame(() => {
    const code = d.defaultView.getComputedStyle($(".diff-line-code"));
    const add = $(".diff-line-add"), del = $(".diff-line-delete");
    return d.activeElement === $(".task-tab:last-child") && d.querySelectorAll(".diff-file-card").length === 2
      && d.querySelectorAll(".diff-file-nav-link").length === 2 && shown($(".diff-line-hunk"))
      && add.querySelector(".diff-line-sign").textContent === "+" && del.querySelector(".diff-line-sign").textContent === "-"
      && !add.querySelector(".diff-old-line-number").textContent && !del.querySelector(".diff-new-line-number").textContent
      && Number(add.querySelector(".diff-new-line-number").textContent) > 0 && Number(del.querySelector(".diff-old-line-number").textContent) > 0
      && d.defaultView.getComputedStyle(add).backgroundColor !== d.defaultView.getComputedStyle(del).backgroundColor
      && code.fontSize === "12.5px" && code.lineHeight === "19.375px" && code.fontVariantLigatures === "none"
      && d.defaultView.getComputedStyle($(".diff-old-line-number")).userSelect === "none";
  }), "keyboard navigation, hunk, distinct colors and dual line numbers");
  await shot("task-diff");
  await click(".diff-collapse-all");
  assert(!await visible(".diff-line-code"));
  await click(".diff-expand-all");
  await click(".diff-wrap-toggle");
  assert.equal(await frame(() => $(".diff-view").dataset.diffWrap), "true");
  const file = `.diff-file-card[data-file-path="src/large.ts"]`;
  for (const result of ["mismatch", "fail", null]) {
    await armDiff(result);
    await click(`${file} .diff-file-load`);
    try {
      await wait(diffStarted, "single-file request");
      assert(await visible(`${file} [aria-busy=true]`));
    } finally { await releaseDiff(); }
    await wait(() => visible(`${file}[data-diff-load-state=${result ? "error" : "loaded"}]`), `file response ${result}`);
    assert.equal(await frame(selector => $(selector).textContent.includes("row639"), file), result === null);
  }
  await key("Escape");
  await settled("#drawer", false);
  await click(`.diff-file-select[data-file-path="src/large.ts"]`);
  await checkExpanded("#drawer");
  assert(await frame(selector => d.activeElement === $(selector), file), "direct link to file");
  await frame(selector => $(selector).click(), task(ids.other));
  await wait(() => frame(title => $("#drawer .detail-name")?.textContent.includes(title), expected.otherSubject), "switch task");
  await checkExpanded("#drawer");
  assert.equal(await frame(() => $(".task-tab:first-child").getAttribute("aria-selected")), "true");
  await key("Escape");
  await settled("#drawer", false);
  await close("#drawer");
  console.log("Task summary, documents, Diff navigation and single-file retries OK");

  const member = "#member-shell";
  const message = "textarea[data-message-input]";
  const relay = "textarea[data-relay-input]";
  const memberDraft = "保留焦点\n下一行";
  const checkBubble = async () => {
    const geometry = await frame(() => {
      const rect = q => $(q)?.getBoundingClientRect().toJSON();
      return { width: d.defaultView.innerWidth, head: rect("#member-head"), name: rect("#member-name"),
        state: $("#member-status").dataset.state, bubble: rect("#member-mini .state-bubble"), visible: shown($("#member-mini .state-bubble")) };
    });
    const { head, name, bubble: b } = geometry;
    assert(geometry.visible && b.top >= head.top && b.bottom <= head.bottom && b.left >= head.left && b.right <= head.right
      && (b.right <= name.left || b.bottom <= name.top || name.right <= b.left || name.bottom <= b.top),
    `member bubble geometry ${JSON.stringify(geometry)}`);
  };
  const checkDraft = async (selector, value) => {
    assert(await frame((q, value) => d.activeElement === $(q) && $(q).value === value, selector, value), `focused draft ${selector}`);
  };
  await click(".node[data-kind=external]");
  await settled(member, false);
  await wait(() => visible(message), "member with messaging enabled");
  await wait(() => frame(() => $(".member-preview-content")?.textContent.includes("最终摘要")), "latest reply");
  assert(await frame(() => d.querySelectorAll(".tr-preview-item").length === 2 && !shown($(".tr-msg-body"))));
  await set(message, memberDraft);
  for (const width of [1100, 760, 360]) {
    await resize(width);
    await settled(member, false);
    await checkBubble();
    await checkDraft(message, memberDraft);
    assert(await frame(q => {
      const composer = $(q), r = composer.getBoundingClientRect(), row = composer.closest(".member-bar-row").getBoundingClientRect();
      const send = $("[data-member-action=send]"), danger = $(".member-actions .danger-zone");
      return shown(composer) && !send.disabled && r.height >= 44 && composer.scrollHeight <= composer.clientHeight + 1
        && composer.scrollWidth <= composer.clientWidth + 1 && r.left >= row.left && r.right <= row.right
        && shown(danger) && r.bottom <= danger.getBoundingClientRect().top;
    }, message), `composer and termination controls at ${width}px`);
  }
  await resize(1100);
  await shot("member-sidebar");
  const avatarSelectors = ["#member-mini .avatar-art", ".detail-member-avatar .avatar-art"];
  await wait(() => frame(selectors => selectors.every(q => shown($(q))), avatarSelectors), "both member avatars");
  await frame(selectors => { d.defaultView.previousArt = selectors.map(q => [$(q), $(q).firstElementChild]); }, avatarSelectors);
  for (const inputTokens of [73, 95]) {
    await writeActivity({ inputTokens });
    await wait(() => frame(n => $(".member-metrics .token-value")?.textContent.startsWith(String(n)), inputTokens), `usage ${inputTokens}`);
    assert(await frame(selectors => selectors.every((q, i) => {
      const [art, sprite] = d.defaultView.previousArt[i];
      return art === $(q) && sprite !== null && sprite === art.firstElementChild;
    }), avatarSelectors), "poll preserved avatar and artwork nodes");
    await checkDraft(message, memberDraft);
  }
  await toggle(member);
  await checkExpanded(member);
  await checkDraft(message, memberDraft);
  await wait(() => frame(() => $(".tr")?.textContent.includes("最终摘要") && shown($(".tr-msg-body"))), "full conversation");
  assert(await frame(() => !shown($(".member-preview")) && $(".member-overview").getBoundingClientRect().right <= $(".tr").getBoundingClientRect().left));
  await shot("member-transcript");
  await resize(360);
  await checkExpanded(member);
  await checkBubble();
  await shot("member-narrow");
  await resize(1100);
  await key("Escape");
  await settled(member, false);
  await checkDraft(message, memberDraft);
  await close(member);
  console.log("Member preview, transcript, two avatar refreshes, multiline draft and geometry OK");

  for (const [kind, change] of [["native", { nativeState: "thinking" }], ["lead", { leadState: "thinking" }]]) {
    await click(`.node[data-kind=${kind}]`);
    await settled(member, false);
    const draft = `请转达 ${kind}`;
    await set(relay, draft);
    assert.notEqual(await frame(() => $("#member-status").dataset.state), "thinking");
    await writeActivity(change);
    await wait(() => frame(() => $("#member-status").dataset.state === "thinking"), `${kind} activity refreshed`);
    await checkDraft(relay, draft);
    assert(await frame(() => !$("[data-member-action=relay]").disabled), `${kind} relay available after refresh`);
    await toggle(member);
    await checkExpanded(member);
    await checkDraft(relay, draft);
    await key("Escape");
    await settled(member, false);
    await checkDraft(relay, draft);
    await close(member);
  }
  console.log("Native and Lead relay availability and drafts OK");

  const media = async (name, value) => {
    await cdp("Emulation.setEmulatedMedia", { features: name ? [{ name, value }] : [] });
    if (name) await wait(() => frame((n, v) => d.defaultView.matchMedia(`(${n}: ${v})`).matches, name, value), name);
  };
  const checkOpaque = () => frame(() => d.defaultView.getComputedStyle($("#drawer")).backdropFilter === "none");
  await media("prefers-reduced-motion", "reduce");
  await click(task(ids.rich));
  await settled("#drawer", false);
  await wait(() => visible(".diff-file-select"), "overview under reduced motion");
  assert.deepEqual(await toggle("#drawer"), [], "no FLIP with reduced motion");
  await checkExpanded("#drawer");
  await click(".task-tab:last-child");
  await wait(() => visible(".diff-line-add"), "Diff with reduced motion");
  for (const [name, value] of [["prefers-reduced-transparency", "reduce"], ["prefers-contrast", "more"], ["forced-colors", "active"]]) {
    await media(name, value);
    assert(await checkOpaque(), name);
    assert(await frame(() => [".diff-line-add", ".diff-line-delete"].every((q, i) => {
      const row = $(q), style = d.defaultView.getComputedStyle(row);
      return shown(row) && row.querySelector(".diff-line-sign").textContent === ["+", "-"][i] && parseFloat(style.borderInlineStartWidth) > 0;
    })), `Diff signs and borders survive ${name}`);
    if (name === "forced-colors") assert.equal(await frame(() => d.defaultView.getComputedStyle($(".diff-line-delete")).borderInlineStartStyle), "dashed");
    await shot(name);
  }
  await media();
  await theme("light");
  await resize(680);
  await checkExpanded("#drawer");
  await wait(() => frame(() => $(".diff-view").dataset.diffWrap === "true"), "narrow Diff wraps by default");
  await shot("light-narrow");
  await key("Escape");
  await settled("#drawer", false);
  await close("#drawer");
  await resize(1100);
  await click("#settings-btn");
  await click("#appearance-solid-minimal");
  await click("#settings-back");
  await wait(() => frame(() => d.documentElement.dataset.surface === "solid-minimal" && shown($(".task-main"))), "solid surface");
  await click(task(ids.rich));
  await settled("#drawer", false);
  await wait(() => visible(".diff-file-select"), "solid file list");
  await click(".diff-file-select");
  await checkExpanded("#drawer");
  assert(await checkOpaque() && await visible(".diff-line-delete"));
  await shot("solid-diff");
  await assertNoSecrets();
  console.log("Reduced motion, transparency, contrast, forced colors, narrow wrap and solid Diff OK");
});
