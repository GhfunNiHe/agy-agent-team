// Isolated Edge + a real stdio server; no connection to an installed plugin or user boards.
import assert from 'node:assert/strict';
import { setSmokeLocale, smokeCopy, smokeLocale } from "./smoke-zip-import-fixture.mjs";
import { withSettingsFixture } from './settings-smoke-fixture.mjs';

await withSettingsFixture(async ({ frame, wait, tool, first, firstToken, secondToken, click, focus, key, set, width, cdp, calls }) => {
  if (smokeLocale) {
    await wait(() => frame(() => shown($('#settings-btn'))), 'settings available after bootstrap');
    await click("#settings-btn");
    await click("#settings-tab-appearance");
    await setSmokeLocale({ frame, set, wait });
    await click("#settings-back");
  }
  await wait(() => frame(() => $('#board-trigger-label')?.textContent === 'settings-a' && $('#sync').hidden), 'first snapshot');
  const copy = await smokeCopy(frame);
  const size = (px, height = 560) => frame(async (px, height) => {
    const w = d.defaultView;
    Object.assign(w.frameElement.style, { width: px + 'px', height: height + 'px' });
    // Let media queries, ResizeObserver, then scrollbar layout run. Sample consecutive paints, not wall time.
    const frames = [];
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => w.requestAnimationFrame(resolve));
      const board = $('#board');
      if (i >= 3) frames.push([board.dataset.layout, board.offsetWidth, $('#stage').clientWidth, $('#app').dataset.width]);
    }
    return frames;
  }, px, height);
  async function sweep(label) {
    const band = [479, 480, 679, 680, 759, 760, ...Array.from({ length: 12 }, (_, i) => 779 + i)];
    const seen = new Map();
    for (const px of [...band, ...band.toReversed()]) {
      const frames = await size(px);
      for (const frame of frames) assert.deepEqual(frame, seen.get(px) ?? frames[0], `${label} ${px}px changed layout at rest`);
      seen.set(px, frames[0]);
    }
    assert.equal(seen.get(779)[0], 'list');
    assert.equal(seen.get(790)[0], 'kanban');
    console.log(label, 'stable in both directions:', seen.size, 'widths; 787px:', seen.get(787));
  }
  await sweep('empty');
  const description = 'Review evidence\n<plain text> & continuation';
  for (let i = 0; i < 4; i++) await tool('team_task_create', { ...first, subject: `Layout sample ${i}`, description });
  await wait(() => frame(() => d.querySelectorAll('.task-card').length === 4), 'four pending tasks');
  await sweep('populated');
  const pointer = () => frame(() => d.dispatchEvent(new d.defaultView.PointerEvent("pointerdown", { bubbles: true })));
  // The short title pill is narrower than the stats panel; its right edge must not be the only anchor.
  const popover = async (trigger, selector) => {
    const motion = await frame((trigger, sel) => {
      const button = $(trigger), panel = $(sel), origin = button.getBoundingClientRect();
      const duration = () => panel.getAnimations().filter(a => !a.transitionProperty).map(a => a.effect.getTiming().duration);
      button.click();
      const start = panel.getBoundingClientRect(), opening = duration();
      button.click();
      const closing = duration(), inert = panel.inert;
      button.click();
      return [opening, closing, duration(), inert, panel.inert,
        ["top", "left", "width", "height"].every(k => Math.abs(origin[k] - start[k]) < 1)];
    }, trigger, selector);
    assert.deepEqual(motion, [[220], [155], [220], true, false, true], `${selector} reverses at its trigger`);
    await wait(() => frame(sel => !$(sel).hidden && !$(sel).getAnimations().length, selector), `expanded ${selector}`);
  };
  await size(379, 338); await pointer();
  await popover('#stats-trigger', '#stats-popover');
  for (const [px, h] of [[379, 338], [280, 198], [360, 480], [681, 350], [920, 740]]) {
    await size(px, h);
    const box = await frame(() => {
      const stats = $('#stats-popover'), r = stats.getBoundingClientRect();
      const hit = stats.contains(d.elementFromPoint(r.left + 20, r.top + 32));
      stats.scrollTop = stats.scrollHeight;
      return [r.left, r.right, r.bottom, hit, stats.scrollWidth <= stats.clientWidth, stats.scrollTop + stats.clientHeight >= stats.scrollHeight - 1];
    });
    assert(box[0] >= 0 && box[1] <= px && box[2] <= h && box.slice(3).every(Boolean), `stats clipped at ${px}x${h}: ${box}`);
    if (px === 379) console.log('379px status panel:', box);
  }
  await popover('#board-trigger', '#board-menu');
  await key('Escape'); await pointer();
  await popover('#activity-toggle', '#activity-list');
  await key('Escape'); await pointer();
  const switchTo = async (button, target, lens, expected) => {
    const motion = await frame((button, target, lens) => {
      $(button).click();
      return [target, lens].map(sel => $(sel).getAnimations().filter(a => !a.transitionProperty && !a.animationName)
        .map(a => a.effect.getTiming().duration));
    }, button, target, lens);
    assert.deepEqual(motion, [[180], [expected]], `content and shared control: ${button}`);
    await wait(() => frame(sel => !$(sel).getAnimations().length, lens), `settled ${button}`);
  };
  const pref = '#show-manual-worktree-merge';
  const prefKey = 'agent-team.manual-worktree-merge';
  await switchTo('#settings-btn', '#view-settings', '#settings-back', 280);
  assert(await frame(sel => !$(sel).checked && $(sel).matches('[aria-describedby]'), pref), 'manual controls are opt-in');
  await switchTo('#settings-tab-models', '#settings-models', '.settings-tabs .lg-pill-indicator', 340);
  await switchTo('#connection-tab-web', '#settings-web-providers', '.connection-tabs .lg-pill-indicator', 340);
  await switchTo('#settings-tab-appearance', '#settings-appearance', '.settings-tabs .lg-pill-indicator', 340);
  // Drive a native select with trusted pointer events: the first Escape must belong to the picker.
  if (await frame(() => d.defaultView.CSS.supports('appearance', 'base-select') && d.defaultView.CSS.supports('selector(select:open)'))) {
    const [x, y] = await frame(() => {
      const picker = $('#crew-compact-mode');
      picker.scrollIntoView({ block: 'center' });
      const box = picker.getBoundingClientRect();
      return [box.left + box.width / 2, box.top + box.height / 2];
    });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    }
    await wait(() => frame(() => $('#crew-compact-mode').matches(':open')), 'native settings picker');
    assert(await frame(() => d.defaultView.getComputedStyle($('#crew-compact-mode'), '::picker(select)').transitionDuration.includes('0.18s')));
    await key('Escape');
    await wait(() => frame(() => !$('#crew-compact-mode').matches(':open')), 'picker closes');
    assert(await frame(() => shown($('#settings-appearance')) && d.activeElement === $('#crew-compact-mode')), 'first Escape stays in settings');
    await pointer();
  }
  await wait(() => frame(() => $('.as-thumbnail[aria-pressed=false]')), 'thumbnails');
  const avatarMove = await frame(() => {
    const preview = $('#avatar-pack-preview .as-preview-avatar');
    preview.scrollIntoView({ block: 'center' });
    $('.as-thumbnail[aria-pressed=false]').click();
    return preview.getAnimations().map(a => a.effect.getTiming().duration);
  });
  assert(avatarMove.includes(260), 'thumbnail moves to preview');
  await switchTo('#settings-back', '#view-main', '#settings-btn', 280);
  console.log('Status, menu reversal, settings, connection lens and avatar preview OK');

  const detail = async (source, trigger, shell, overlay = false) => {
    await pointer();
    const result = await frame((source, trigger, shell) => {
      const from = $(source).getBoundingClientRect();
      $(trigger).focus({ preventScroll: true });
      $(trigger).click();
      const node = $(shell), rect = node.getBoundingClientRect();
      const timing = sel => sel.getAnimations().map(a => a.effect.getTiming()).map(({duration, delay}) => [duration, delay]);
      return { measured: [rect.left - from.left, rect.top - from.top, rect.width - from.width, rect.height - from.height],
        timing: [timing(node), timing(node.querySelector('.morph-inner')), timing($('#scrim'))],
        source: d.defaultView.getComputedStyle($(source)).visibility, inert: $('#app').inert,
        shade: d.defaultView.getComputedStyle($('#scrim')).backdropFilter };
    }, source, trigger, shell);
    assert(result.measured.every(delta => Math.abs(delta) < 1), JSON.stringify(result));
    assert.deepEqual(result.timing, [[[400, 0]], [[220, 110]], overlay ? [[320, 0]] : []]);
    assert.equal(result.source, overlay ? 'hidden' : 'visible');
    assert.equal(result.inert, overlay);
    assert.equal(result.shade, 'none');
    await wait(() => frame(sel => $(sel).matches('.is-expanded:not(.is-animating)') && $(sel).offsetWidth, shell), 'expanded');
    assert(await frame((sel, overlay) => {
      const sidebar = $(sel), box = sidebar.getBoundingClientRect(), w = d.defaultView;
      return box.right >= w.innerWidth - 12 && box.right <= w.innerWidth && box.bottom >= w.innerHeight - 12
        && box.height >= w.innerHeight - (overlay ? 16 : 100) && sidebar.scrollWidth <= sidebar.clientWidth + 1
        && (overlay ? (box.width === w.innerWidth - 12 && sidebar.matches('[aria-modal=true]') && !$('#scrim').hidden)
          : (Math.abs(box.width - Math.min(520, w.innerWidth * .44)) < 1 && $('#stage').getBoundingClientRect().right <= box.left
            && sidebar.matches('[role=complementary]') && $('#scrim').hidden && !$('#app').inert));
    }, shell, overlay), `${shell}: dock must reach the bottom, reserving board space only when wide`);
  };
  const closed = async () => wait(() => frame(() => !$('#app').inert && $('#member-shell').hidden && $('#drawer').hidden && $('#scrim').hidden
    && !$('.is-morph-source, .morph-shell.is-animating, .morph-shell.is-closing')), 'focus, source and overlay released');
  await size(920, 740);
  await detail('.task-card', '.task-main', '#drawer');
  await wait(() => frame(expected => $('.task-description')?.textContent === expected, description), 'literal, full task body');
  assert.equal(await frame(() => $('#drawer').contains(d.activeElement)), true);
  await size(360, 520);
  assert(await frame(() => $('#app').inert && !$('#scrim').hidden && $('#drawer').matches('[aria-modal=true]')));
  await key('Tab', 8);
  assert.equal(await frame(() => $('#drawer').contains(d.activeElement)), true, 'Shift+Tab remains in modal');
  await pointer();
  const back = await frame(() => {
    $('#stage').scrollTop = $('#stage').scrollHeight;
    const shell = $('#drawer'), target = shell.getBoundingClientRect(), source = $('.task-card').getBoundingClientRect();
    $('#scrim').click();
    const effect = shell.getAnimations()[0].effect;
    const end = new d.defaultView.DOMMatrix(effect.getKeyframes().at(-1).transform);
    return [target.width, effect.getTiming().duration, Math.round(end.e - source.left + target.left), Math.round(end.f - source.top + target.top),
      $('#drawer-panel').getAnimations()[0].effect.getTiming().duration];
  });
  assert.deepEqual(back, [348, 340, 0, 0, 90]);
  await closed();
  assert(await frame(() => d.activeElement === $('.task-main')));
  await size(920, 740);
  await detail('.node', '.node', '#member-shell');
  await size(360, 520);
  assert(await frame(() => $('#app').inert && !$('#scrim').hidden && $('#member-shell').matches('[aria-modal=true]')));
  await size(920, 740);
  assert(await frame(() => !$('#app').inert && $('#scrim').hidden && $('#member-shell').matches('[role=complementary]')));
  await click('#member-back'); await closed();
  assert(await frame(() => d.activeElement === $('.node')));
  await click('.node'); await key('Escape'); await key('Escape'); await closed();
  await size(360, 520);
  await detail('.task-card', '.task-main', '#drawer', true);
  await key('Escape'); await closed();
  await size(920, 740);
  await pointer();
  await frame(() => { $('.task-main').click(); $('.task-main').click(); }); await closed();
  await click('.task-main'); await key('Escape'); await closed();
  await pointer();
  await click('.task-main'); await click('#drawer .detail-head .detail-close'); await closed();
  console.log('Details: source/target geometry, real body, interruption, focus, narrow resize and scroll OK');

  // A closed drawer and a restored wide board are separate layout conditions.
  // Assert the source columns before sampling the click animation synchronously.
  await wait(() => frame(() => $('#board').dataset.layout === 'kanban'
    && d.querySelectorAll('.kanban-col').length === 3), 'three kanban columns restored after undocking');
  assert.deepEqual(await frame(() => Array.from(d.querySelectorAll('.kanban-col'), col => col.dataset.colKey)),
    ['pending', 'in_progress', 'completed']);
  const filter = status => frame(status => {
    $(`.board-filter[data-filter="${status}"]`).click();
    const times = (node) => node.getAnimations().map(a => [a.effect.getTiming().duration, a.effect.getTiming().delay]);
    return { pill: times($('.filter-pill-bg')), columns: Array.from(d.querySelectorAll('.kanban-col'), col => [col.dataset.colKey, times(col)]) };
  }, status);
  assert.deepEqual(await filter('pending'), { pill: [[340, 0]], columns: [['pending', [[360, 0]]]] });
  const restored = await filter('all');
  assert.deepEqual(restored.columns, [['pending', [[360, 0]]], ['in_progress', [[320, 0]]], ['completed', [[320, 45]]]]);
  await filter('completed'); await filter('pending');
  const start = calls.length;
  await wait(() => calls.slice(start).some(c => c.name === 'team_ui_get_snapshot' && c.done), 'next real snapshot');
  await wait(() => frame(() => !$('.filter-pill-bg').getAnimations().length && !$('.kanban-col').getAnimations().length), 'quiet after refresh');
  assert(await frame(() => Math.abs($('.filter-pill-bg').getBoundingClientRect().left - $('.board-filter[aria-pressed=true]').getBoundingClientRect().left) < 1));
  await filter('all');
  // Claim a fixture task so that real member and task detail have the same explicit target.
  const { body: owned } = await tool('team_task_create', { ...first, subject: 'Manual toolbar fixture', description });
  await tool('team_task_update', { ...first, task_id: owned.id, expected_revision: owned.revision, action: 'claim', caller_role: 'member', caller: 'ext:fixture' });
  const external = '.node[data-kind=external]';
  await wait(() => frame(s => shown($(s)), external), 'external teammate');
  await detail(external, external, '#member-shell');
  assert(await frame(label => !$('.member-worktree, .worktree-actions') && !$('#member-actions').textContent.includes(label), copy('worktree.merge.build.checkBtn')));
  await key('Escape'); await closed(); await pointer();
  await click('#settings-btn'); await click(pref);
  assert.equal(await frame(k => d.defaultView.localStorage.getItem(k), prefKey), 'true');
  await click('#settings-back');
  await wait(() => frame(() => !$('#view-main').getAnimations().length), 'back to board');
  await detail(external, external, '#member-shell');
  const toolbar = await frame(() => {
    const bar = $('#member-actions .worktree-actions');
    return [bar?.querySelector('select')?.value, ...Array.from(bar?.querySelectorAll('button') ?? [], b => b.textContent)];
  });
  assert.deepEqual(toolbar, ["squash", copy("worktree.merge.build.checkBtn"), copy("worktree.merge.build.mergeBtn")]);
  // The parent window has the same origin. Use genuine storage events, not a synthetic DOM click.
  const mirror = async (value, selector) => {
    await frame((k, on) => window.localStorage.setItem(k, String(on)), prefKey, value);
    await wait(() => frame((s, on, pref) => Boolean($(s)) === on && $(pref).checked === on, selector, value, pref), 'live toolbar preference');
  };
  await mirror(false, '.member-worktree');
  assert(await frame(label => !$('#member-actions .worktree-actions') && !$('#member-actions').textContent.includes(label), copy('worktree.merge.build.status')));
  await mirror(true, '.member-worktree');
  await key('Escape'); await closed(); await pointer();
  await click(`.task-card[data-task-id="${owned.id}"] .task-main`);
  await wait(() => frame(() => $('#drawer .worktree-actions') && $('.task-description')?.textContent.includes('Review evidence')), 'task toolbar');
  const startDiff = calls.filter(c => c.name === 'team_ui_task_diff').length;
  await mirror(false, '#drawer .worktree-actions');
  const beforeToggle = calls.length;
  await wait(() => calls.slice(beforeToggle).some(c => c.name === 'team_ui_get_snapshot' && c.done), 'poll after preference');
  assert.equal(calls.filter(c => c.name === 'team_ui_task_diff').length, startDiff, 'preference does not reload diff');
  assert.equal(calls.some(c => c.name === 'team_ui_worktree_merge'), false, 'no merge on toggle');
  await key('Escape'); await closed(); await pointer();
  console.log('Manual Worktree: default off, opt-in, external ownership, live storage changes, no merge/diff reload OK');

  async function verifyInstant(reason) {
    const result = await frame(() => {
      $('.task-main').click();
      const opened = !$('#drawer').hidden && !$('#drawer').getAnimations().length && !$('.is-morph-source');
      $('#drawer .detail-head .detail-close').click();
      return opened && $('#drawer').hidden && $('#scrim').hidden && !$('#app').inert;
    });
    assert(result, reason);
    await wait(() => frame(() => $('#board').dataset.layout === 'kanban' && d.querySelectorAll('.kanban-col').length === 3), `${reason}: board restored after closing drawer`);
    const next = await filter('pending');
    assert.deepEqual(next, { pill: [], columns: [['pending', []]] }, reason);
    await filter('all');
  }
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await verifyInstant('prefers-reduced-motion');
  await cdp('Emulation.setEmulatedMedia', { features: [] });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 940, height: 740, deviceScaleFactor: 4, mobile: false });
  await verifyInstant('4x DPR');
  await cdp('Emulation.clearDeviceMetricsOverride');
  await width(360); await click('#settings-btn');
  const logo = 'builtin:community-vendor-logos';
  await wait(() => frame(() => $('#avatar-active-pack')?.value === 'builtin:chibi-doll'), 'original default');
  await set('#avatar-active-pack', logo);
  await wait(() => frame(logo => $('#avatar-active-pack').value === logo && !$('#avatar-active-pack').disabled
    && d.querySelectorAll('.as-thumbnail').length >= 10 && $('#avatar-pack-delete').hidden, logo), 'built-in logos');
  await wait(() => frame(() => d.documentElement.clientWidth === 360 && $('#app').dataset.width === 'tight'), '360px settings layout');
  const bottom = await frame(() => {
    const stage = $('#stage'); stage.scrollTop = stage.scrollHeight;
    return [stage.scrollTop > 0, $('#settings-avatars').getBoundingClientRect().bottom <= d.defaultView.innerHeight, stage.scrollWidth <= stage.clientWidth];
  });
  assert.deepEqual(bottom, [true, true, true], 'settings ends in reach, without horizontal overflow');
  await click('#appearance-solid-minimal'); await click('#settings-back'); await size(920, 740);
  await verifyInstant('solid-minimal');
  await focus('#board-trigger'); await key('ArrowDown');
  assert(await frame(() => d.activeElement.matches('.board-option-select') && !$('.board-option button button') && Boolean($('.board-option > .board-option-archive'))));
  const menuStart = calls.length;
  await click('.board-option[data-board-id="settings-b"] .board-option-archive');
  await wait(() => frame(() => shown($('.toast-undo')) && $('#toast').textContent.includes('settings-b')), 'archive a different board');
  const isArchived = async token => (await tool('team_ui_get_snapshot', { view_token: token })).body.archived;
  assert.equal(await isArchived(secondToken), true);
  assert.equal(await isArchived(firstToken), false);
  assert.equal(await frame(() => $('#board-trigger-label').textContent), 'settings-a');
  await click('.toast-undo');
  await wait(() => frame(label => $('#toast').textContent.includes(label), copy('chrome.board.restored', { boardId: 'settings-b' })), 'undo archive');
  assert.equal(await isArchived(secondToken), false);
  assert.equal(await frame(() => $('#board-trigger-label').textContent), 'settings-a');
  assert.equal(calls.slice(menuStart).some(call => call.name === 'team_ui_select_board'), false);
  const path = await tool('team_ui_worktree_check', { view_token: firstToken, path_only: true, member_id: 'ext:absent' });
  assert.equal(path.body.worktree_path, null);
  console.log('Filter, poll, 3 motion fallbacks, logo selection, settings scroll and board menu OK');

  // v0.6.3 panels: P2-17 retarget/reopen, P2-18 motion hand-off, P2-12 live refresh, P1-07 retry copy.
  await pointer();
  await click('#settings-btn');
  await wait(() => frame(() => shown($('#view-settings'))), 'settings for surface restore');
  await click('#appearance-liquid-glass');
  assert(await frame(() => $('#appearance-liquid-glass').getAttribute('aria-pressed') === 'true'
    && d.documentElement.dataset.surface !== 'solid-minimal'), 'liquid glass restored for the motion checks');
  await click('#settings-back');
  await wait(() => frame(() => shown($('#view-main')) && !$('#view-main').getAnimations().length), 'board after surface restore');

  const cardIds = await frame(() => [...d.querySelectorAll('.task-card[data-task-id]')].map(card => card.dataset.taskId));
  assert(cardIds.length >= 2, `two cards are required for retargeting: ${cardIds}`);
  const cardA = cardIds[0], cardB = cardIds[1];
  const cardMain = id => `.task-card[data-task-id='${id}'] .task-main`;
  const cardTitle = id => frame(id => d.querySelector(`.task-card[data-task-id='${id}'] .task-subject`)?.textContent, id);

  // P2-17: a second card clicked mid-open continues from the pose the reader can see.
  const redirect = await frame((a, b) => {
    const main = id => d.querySelector(`.task-card[data-task-id='${id}'] .task-main`);
    main(a).click();
    const shell = $('#drawer'), view = d.defaultView;
    for (const effect of shell.getAnimations({ subtree: true })) { effect.pause(); effect.currentTime = 120; }
    const pose = view.getComputedStyle(shell).transform;
    const content = Number(view.getComputedStyle($('#drawer-panel')).opacity);
    const opacity = Number(view.getComputedStyle(shell).opacity);
    main(b).click();
    const animations = shell.getAnimations();
    const first = animations[0]?.effect.getKeyframes()[0] ?? {};
    const matrix = value => new view.DOMMatrix(value === 'none' || value === undefined ? undefined : value);
    const from = matrix(pose), to = matrix(first.transform);
    return {
      amount: animations.length,
      durations: animations.map(animation => animation.effect.getTiming().duration),
      pose: [from.a, from.e, from.f], first: [to.a, to.e, to.f],
      opacity, firstOpacity: Number(first.opacity),
      content, firstContent: Number($('#drawer-panel').getAnimations()[0]?.effect.getKeyframes()[0].opacity),
      expanded: shell.classList.contains('is-expanded'), closing: shell.classList.contains('is-closing'),
    };
  }, cardA, cardB);
  assert.equal(redirect.amount, 1, 'a retarget owns a single shell animation');
  assert(redirect.durations[0] >= 120 && redirect.durations[0] < 400, `retarget keeps the remaining time: ${redirect.durations}`);
  assert(Math.abs(redirect.pose[0] - redirect.first[0]) < 0.001 && Math.abs(redirect.pose[1] - redirect.first[1]) < 0.01
    && Math.abs(redirect.pose[2] - redirect.first[2]) < 0.01, `retarget continues from the visible transform: ${redirect.pose} -> ${redirect.first}`);
  assert(Math.abs(redirect.opacity - redirect.firstOpacity) < 0.02, 'retarget keeps the visible opacity');
  assert(Math.abs(redirect.content - redirect.firstContent) < 0.02 && redirect.content < 0.2, 'retarget keeps the visible inner opacity');
  assert(redirect.expanded && !redirect.closing, 'retarget keeps the new detail opening');
  await wait(() => frame(() => $('#drawer').matches('.is-expanded:not(.is-animating)') && !$('#drawer').getAnimations().length), 'retarget settled');
  assert.equal(await frame(() => $('#drawer .detail-name')?.textContent), await cardTitle(cardB), 'the drawer follows the newest card');
  await key('Escape'); await closed();
  assert(await frame(id => d.activeElement === d.querySelector(`.task-card[data-task-id='${id}'] .task-main`), cardB), 'focus returns to the newest source');

  // P2-17: opening another card mid-close settles the same shell open, without replaying.
  await pointer(); await click(cardMain(cardA));
  await wait(() => frame(() => $('#drawer').matches('.is-expanded:not(.is-animating)')), 'open before reversing close');
  const midClose = await frame(b => {
    const shell = $('#drawer');
    shell.querySelector('.detail-head .detail-close').click();
    for (const effect of shell.getAnimations({ subtree: true })) { effect.pause(); effect.currentTime = 90; }
    const midClose = shell.classList.contains('is-closing') && !shell.hidden;
    const pose = d.defaultView.getComputedStyle(shell).transform;
    d.querySelector(`.task-card[data-task-id='${b}'] .task-main`).click();
    const start = shell.getAnimations()[0]?.effect.getKeyframes()[0].transform;
    return { midClose, pose, start };
  }, cardB);
  assert(midClose.midClose, 'the close animation is still running before the second card is clicked');
  assert.equal(midClose.start, midClose.pose, 'reopening continues from the measured closing frame');
  await wait(() => frame(() => !$('#drawer').getAnimations().length), 'reopened detail settled');
  const reopened = await frame(() => {
    const shell = $('#drawer');
    return { hidden: shell.hidden, expanded: shell.classList.contains('is-expanded'),
      animating: shell.classList.contains('is-animating'), closing: shell.classList.contains('is-closing'),
      inert: $('#app').inert, title: $('#drawer .detail-name')?.textContent };
  });
  assert.deepEqual([reopened.hidden, reopened.expanded, reopened.animating, reopened.closing, reopened.inert],
    [false, true, false, false, false], `mid-close reopen settles open: ${JSON.stringify(reopened)}`);
  assert.equal(reopened.title, await cardTitle(cardB));
  await key('Escape'); await closed();
  assert(await frame(id => d.activeElement === d.querySelector(`.task-card[data-task-id='${id}'] .task-main`), cardB));

  // P2-18: a preference changed mid-flight reaches the intended end state at once.
  await pointer();
  await click(cardMain(cardA));
  await wait(() => frame(() => $('#drawer').matches('.is-expanded.is-animating')), 'drawer animating before the reduce switch');
  await frame(() => {
    const w = d.defaultView;
    w.motionCheck = new Promise(resolve => w.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
      w.queueMicrotask(() => resolve([$('#drawer').classList.contains('is-animating'), $('#drawer').getAnimations().length]));
    }, { once: true }));
  });
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.deepEqual(await frame(() => d.defaultView.motionCheck), [false, 0], 'motion ends in the media change turn, before any resize');
  await wait(() => frame(() => !$('#drawer').hidden && $('#drawer').matches('.is-expanded:not(.is-animating)')
    && !$('#drawer').getAnimations().length && !$('.is-morph-source')), 'reduce settles the open drawer');
  await click('#drawer .detail-head .detail-close'); await closed();
  await cdp('Emulation.setEmulatedMedia', { features: [] });
  await wait(() => frame(() => !d.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches), 'normal motion restored');
  await click(cardMain(cardA));
  await wait(() => frame(() => $('#drawer').matches('.is-expanded.is-animating')), 'drawer animating before the DPR switch');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 940, height: 740, deviceScaleFactor: 4, mobile: false });
  await size(911, 740); await size(920, 740);
  await wait(() => frame(() => !$('#drawer').hidden && $('#drawer').matches('.is-expanded:not(.is-animating)')
    && !$('#drawer').getAnimations().length), '4x DPR settles the open drawer');
  await click('#drawer .detail-head .detail-close'); await closed();
  await cdp('Emulation.clearDeviceMetricsOverride');

  // P2-12: a snapshot repaint refreshes stale fields without stealing focus, draft or scroll.
  await frame(key => window.localStorage.setItem(key, 'true'), prefKey);
  await wait(() => frame(key => window.localStorage.getItem(key) === 'true', prefKey), 'manual toolbar preference');
  await click(cardMain(owned.id));
  await wait(() => frame(() => $('#drawer .worktree-actions') && $('.task-description')?.textContent.includes('Review evidence')), 'owned task detail');
  const diffLoaded = calls.filter(call => call.name === 'team_ui_task_diff').length;
  const draft = await frame(() => {
    const select = $('#drawer .worktree-actions select');
    const panel = $('#drawer-panel');
    select.focus();
    select.value = 'merge';
    select.dispatchEvent(new d.defaultView.Event('change', { bubbles: true }));
    panel.scrollTop = Math.min(180, Math.max(0, panel.scrollHeight - panel.clientHeight));
    return { focused: d.activeElement === select, value: select.value, scroll: panel.scrollTop };
  });
  assert.deepEqual([draft.focused, draft.value], [true, 'merge'], 'strategy draft is focused before the refresh');
  const revision = (await tool('team_task_get', { ...first, task_id: owned.id })).body.revision;
  const refreshedTitle = 'Manual toolbar fixture (P2-12 refreshed)';
  await tool('team_task_update', { ...first, task_id: owned.id, expected_revision: revision, action: 'edit',
    subject: refreshedTitle, description: description + ' P2-12 keeps drafts on refresh.', caller: 'lead', caller_role: 'lead' });
  await wait(() => frame(title => $('#drawer .detail-name')?.textContent === title && $('.task-description')?.textContent.includes('P2-12 keeps drafts on refresh'), refreshedTitle), 'focused detail follows the new revision and lazy description');
  const after = await frame(() => {
    const select = $('#drawer .worktree-actions select');
    const panel = $('#drawer-panel');
    return { focused: d.activeElement === select, value: select.value, scroll: panel.scrollTop,
      description: $('.task-description')?.textContent };
  });
  assert.equal(after.value, 'merge', 'the strategy draft survives the repaint');
  assert(after.focused, 'focus survives the snapshot repaint');
  assert(after.description.includes('P2-12 keeps drafts on refresh'), 'the detail refreshes instead of staying stale');
  assert(Math.abs(after.scroll - draft.scroll) <= 32, `scroll preserved: ${draft.scroll} -> ${after.scroll}`);
  await wait(() => calls.filter(call => call.name === 'team_ui_task_diff').length > diffLoaded, 'diff reloads for the new revision');
  const diffAfterRefresh = calls.filter(call => call.name === 'team_ui_task_diff').length;
  const quiet = calls.length;
  await wait(() => calls.slice(quiet).filter(call => call.name === 'team_ui_get_snapshot' && call.done).length >= 2, 'two further polls');
  assert.equal(calls.filter(call => call.name === 'team_ui_task_diff').length, diffAfterRefresh, 'the diff is cached per task revision');

  // P1-07: recovery copy hands the task to a new member, never claims an in-place switch.
  const retryView = await frame(configureLabel => {
    const drawer = $('#drawer');
    const sections = [...drawer.querySelectorAll('.detail-section')].map(section => section.querySelector('.section-title')?.textContent ?? '');
    return { sections, text: drawer.textContent,
      lead: Boolean(drawer.querySelector('[data-focus-key=lead-handoff]')),
      retry: Boolean(drawer.querySelector('[data-focus-key=retry]')),
      configure: drawer.querySelector('[data-section=recovery]')?.textContent.includes(configureLabel) };
  }, copy('taskRetry.retryUnavailableNote.copy'));
  assert(retryView.sections.some(title => title === copy('taskRetry.sectionTitle')), `recovery section for an in-progress external task: ${retryView.sections}`);
  assert(!/原地|in.place/i.test(retryView.text), 'retry copy never claims an in-place switch');
  assert(!/并停止当前负责人|stops? the (current|old) (owner|member)/i.test(retryView.text), 'retry copy never promises the old member stops');
  assert(retryView.lead || retryView.retry || retryView.configure, 'manual Lead hand-off or the configure hint stays available');
  await key('Escape'); await closed();
  console.log('P2-12 refresh, P2-17 retarget/reopen, P2-18 motion hand-off and P1-07 retry copy OK');
});
