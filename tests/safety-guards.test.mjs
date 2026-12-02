// 四个安全边界的回归看守：保活点击、红包只撤唯一目标、发送前回读、置顶回读。
//
// 每条都必须能在「把守卫改回不安全版本」时变红：
// 变异手法只改 miniapp/node/lib 里的生产代码，不改本文件。
import {
  postComment, classifyKeepAliveOverlay, runKeepAliveRound, startControlListener,
  KEEP_ALIVE_SAFE_BUTTON_TEXTS, KEEP_ALIVE_AFK_TITLE_PATTERN, isPassiveOverlaySelector, SELECTORS,
} from '../miniapp/node/lib/douyin-dom.mjs';
import {
  performSendRedPacket, selectVoidTarget, durationTierPattern, waitForNewActiveRow,
  rowKeyOf, extractRedPacketIdentity, rowTierMatches, RED_PACKET_SELECTORS,
} from '../miniapp/node/lib/red-packet.mjs';
import { ok, isSendUnconfirmed } from '../miniapp/node/lib/result.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOUYIN_DOM = path.resolve(HERE, '..', 'miniapp', 'node', 'lib', 'douyin-dom.mjs');
const RED_PACKET_SRC = path.resolve(HERE, '..', 'miniapp', 'node', 'lib', 'red-packet.mjs');

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const noSleep = async () => ({ ok: true });
const EXP = { identity: '首格', amount: 5.88, count: 100 };

// =========================================================================
// 保活点击：保活循环不得无条件点击任意 auxo 主按钮
// =========================================================================
{
  // 非挂机弹窗（下播确认/作废确认/删除商品确认）——正是旧实现会误点的场景
  const cases = [
    ['下播确认', '确认结束本场直播？', '确定'],
    ['作废确认', '确认作废该红包？作废后不可恢复', '确定'],
    ['删除商品确认', '确认删除该商品？', '删除'],
    ['讲解录制引导', '开启讲解录制及分发', '我知道了'],
    ['无标题只剩正文', '', '确定'],
  ];
  for (const [name, title, buttonText] of cases) {
    const r = classifyKeepAliveOverlay({ index: 0, title, buttonText });
    check('保活点击 非挂机弹窗不点击：' + name, r.click === false, r);
  }
}
{
  // 标题对但按钮文案不在安全集合：仍然不点（只认整串相等，不做包含匹配）
  const r1 = classifyKeepAliveOverlay({ index: 0, title: '长时间未操作，直播仍在继续', buttonText: '确定' });
  check('保活点击 标题命中但按钮是「确定」也不点', r1.click === false, r1);
  const r2 = classifyKeepAliveOverlay({ index: 0, title: '长时间未操作', buttonText: '继续观看（放弃直播）' });
  check('保活点击 按钮文案只做整串相等，不做包含匹配', r2.click === false, r2);
}
{
  // 读不到标题或文案：无法确认身份 ⇒ 零点击（点不下去比误点安全）
  const a = classifyKeepAliveOverlay({ index: 0, title: null, buttonText: '我知道了' });
  check('保活点击 读不到标题不点', a.click === false && a.reason === 'unreadable', a);
  const b = classifyKeepAliveOverlay({ index: 0, title: '挂机提示', buttonText: null });
  check('保活点击 读不到按钮文案不点', b.click === false && b.reason === 'unreadable', b);
  const c = classifyKeepAliveOverlay({ index: 0, title: '挂机提示', buttonText: '   ' });
  check('保活点击 空白按钮文案不点', c.click === false, c);
}
{
  // 真挂机弹窗：标题 + 按钮双命中才点（这是保活本该做的事，修复不能把正常功能一起关掉）
  for (const text of KEEP_ALIVE_SAFE_BUTTON_TEXTS) {
    const r = classifyKeepAliveOverlay({ index: 0, title: '检测到你长时间未操作，直播仍在继续', buttonText: text });
    check('保活点击 真挂机弹窗可点击（按钮「' + text + '」）', r.click === true && r.reason === 'afk', r);
  }
  const r = classifyKeepAliveOverlay({ index: 0, title: '挂机提醒', buttonText: '我知道了' });
  check('保活点击 标题含「挂机」也命中', r.click === true, r);
}
{
  // 直播总结关闭图标是 svg 非确认框：保留既有直接点击行为。
  // 用选择器内容识别（不靠数组下标），下标移动不会把确认按钮误判成被动放行。
  const passiveSel = SELECTORS.OVERLAYS[1];
  const r = classifyKeepAliveOverlay({ selector: passiveSel, title: null, buttonText: null });
  check('保活点击 直播总结关闭图标保持可点击', r.click === true && r.reason === 'passive', r);
  check('保活点击 被动识别依据选择器而非下标',
    isPassiveOverlaySelector(passiveSel) === true && isPassiveOverlaySelector(SELECTORS.OVERLAYS[0]) === false,
    { passive: passiveSel, main: SELECTORS.OVERLAYS[0] });
  // 把确认按钮伪装成下标 1：仍必须走双重识别，不得被动放行
  const disguised = classifyKeepAliveOverlay({ selector: SELECTORS.OVERLAYS[0], index: 1, title: '确认结束本场直播？', buttonText: '确定' });
  check('保活点击 下标 1 的确认按钮不会被被动放行', disguised.click === false, disguised);
}
// 端到端：runKeepAliveRound 在「非挂机弹窗在场」时一次都不点
const overlayEl = ({ title, buttonText }) => ({
  textContent: async () => buttonText,
  evaluate: async () => ({ title, buttonText }),
  dispatchEvent: async () => { clicks.push(buttonText); },
});
let clicks = [];
{
  clicks = [];
  const afkModalBtn = overlayEl({ title: '长时间未操作，直播仍在继续', buttonText: '确定' });
  const page = {
    isClosed: () => false,
    async $(sel) {
      if (sel === SELECTORS.OVERLAYS[0]) return afkModalBtn;
      return null;
    },
  };
  const r = await runKeepAliveRound(page, null);
  check('保活点击 端到端：下播/作废类确认框零点击', r.clicked === 0 && clicks.length === 0, { r, clicks });
  check('保活点击 端到端：跳过原因被记录', r.skipped.length === 1 && r.skipped[0].reason === 'button-mismatch', r.skipped);
}
{
  clicks = [];
  const realAfk = overlayEl({ title: '检测到你长时间未操作，直播仍在继续', buttonText: '继续直播' });
  const page = { isClosed: () => false, async $(sel) { return sel === SELECTORS.OVERLAYS[0] ? realAfk : null; } };
  const r = await runKeepAliveRound(page, null);
  check('保活点击 端到端：真挂机弹窗仍被点掉一次（保活没被修复废掉）', r.clicked === 1 && clicks.length === 1, { r, clicks });
}
{
  // 读不到弹窗标题（evaluate 抛错）：不点，且记 warn
  clicks = [];
  const warns = [];
  const broken = {
    textContent: async () => '确定',
    evaluate: async () => { throw new Error('iframe 重载'); },
    dispatchEvent: async () => { clicks.push('确定'); },
  };
  const page = { isClosed: () => false, async $(sel) { return sel === SELECTORS.OVERLAYS[0] ? broken : null; } };
  const r = await runKeepAliveRound(page, (lvl, msg) => warns.push(msg));
  check('保活点击 读不到弹窗身份时零点击', r.clicked === 0 && clicks.length === 0, { r, clicks });
  check('保活点击 跳过时发出可执行 warn', warns.length === 1 && /不点击/.test(warns[0]), warns);
}
{
  // 行为级看守（比文本断言可靠）：把「确认类弹窗」挂在 OVERLAYS 的**每一个**选择器上，
  // 用真实 startControlListener 驱动一轮保活，必须一次都不点。
  // 这样无论代码怎么改写（字面量、索引、临时变量），只要还在盲目点击就会红。
  for (const sel of SELECTORS.OVERLAYS) {
    if (isPassiveOverlaySelector(sel)) continue; // 关闭图标本就允许点
    const clicked_ = [];
    const confirmBtn = {
      textContent: async () => '确定',
      evaluate: async () => ({ title: '确认结束本场直播？', buttonText: '确定' }),
      dispatchEvent: async () => { clicked_.push(sel); },
    };
    const fakePage = {
      isClosed: () => false,
      async $(s) { return s === sel ? confirmBtn : null; },
      on() {}, off() {},
    };
    const warns_ = [];
    // 直接驱动一轮（等价于 keep 循环体内那一步），不依赖文本形状
    const round = await runKeepAliveRound(fakePage, (lvl, msg) => warns_.push(msg));
    check('保活点击 行为看守：确认弹窗在 ' + sel.slice(-24) + ' 上零点击',
      round.clicked === 0 && clicked_.length === 0, { round, clicked: clicked_ });
  }
}
{
  // 结构看守：keep 循环体内不得出现「对 $() 取到的元素直接 dispatchEvent 点击」
  // 这一形状（把判定挪走或改写法都会被抓住）。
  const src = readFileSync(DOUYIN_DOM, 'utf8');
  // 兼容两种写法：旧的自调用 `const keep = async () => {…}; keep();`
  // 与新的「可等待循环」`const loop = (async () => {…})().catch(…)`。
  // 抽出的仍是循环体本身，下面几条断言的意图不变。
  const legacy = src.indexOf('const keep = async ()');
  const isLegacy = legacy >= 0;
  const keepBody = src.slice(isLegacy ? legacy : src.indexOf('const loop = (async () =>'));
  const endMarker = isLegacy ? 'keep();' : '})().catch(';
  const keepFn = keepBody.slice(0, keepBody.indexOf(endMarker));
  check('保活点击 保活循环调用判定函数', /runKeepAliveRound\(page/.test(keepFn), keepFn.slice(0, 120));
  // 盲点的形状是：循环体内拿到 OVERLAYS 列表并逐个 dispatchEvent。
  // 循环体里唯一允许的点击是「新评论按钮」（它不是确认框，属既有安全行为）。
  // 说明：这条是文本形状看守，硬编码复制选择器字符串可绕过；行为级看守在上面那组
  // （逐个 OVERLAYS 挂确认弹窗、真实驱动一轮）才是主要依据，这条只补「把判定挪回循环体」。
  const mentionsOverlays = /OVERLAYS/.test(keepFn); // 覆盖 SELECTORS.OVERLAYS 与 SELECTORS['OVERLAYS']
  const dispatchTargets = (keepFn.match(/\bdispatchEvent\s*\(/g) || []).length;
  const dispatchOnNewCommentOnly = dispatchTargets === 1 && /nb\.dispatchEvent/.test(keepFn);
  check('保活点击 保活循环体内不再引用 OVERLAYS 列表', mentionsOverlays === false, keepFn.slice(0, 240));
  check('保活点击 保活循环体内唯一的点击是新评论按钮',
    dispatchOnNewCommentOnly === true, { dispatchTargets, keepFn: keepFn.slice(0, 240) });
}
{
  const warns = [];
  const spy = overlayEl({ title: '确认结束本场直播？', buttonText: '确定' });
  const page = {
    isClosed: () => true, // 让 keep 循环立刻退出，只验证不会被无条件点击
    async $(sel) { return sel === SELECTORS.OVERLAYS[0] ? spy : null; },
    on() {}, off() {},
  };
  const stop = startControlListener(page, () => {}, (lvl, msg) => warns.push(msg));
  stop();
  check('保活点击 监听入口可正常解绑（未因改动破坏返回值契约）', typeof stop === 'function');
}

// =========================================================================
// 红包作废：只作废唯一目标；无法唯一判定则停止；投放需回读新增生效行
// =========================================================================
{
  const r0 = selectVoidTarget([], '10分钟');
  check('红包作废 无生效中行：不作废，直接投放', r0.action === 'none', r0);
  const r1 = selectVoidTarget([{ text: '旧红包 ¥1.00 10个 生效中' }], '10分钟');
  check('红包作废 只有一条生效中：就撤这一条', r1.action === 'void' && r1.target.text === '旧红包 ¥1.00 10个 生效中', r1);
  const r2 = selectVoidTarget([
    { text: 'A ¥1.00 20分钟 生效中' },
    { text: 'B ¥2.00 10分钟 生效中' },
  ], '10分钟');
  check('红包作废 多条但档位唯一命中：只撤命中的那条', r2.action === 'void' && r2.target.text === 'B ¥2.00 10分钟 生效中', r2);
  const r3 = selectVoidTarget([
    { text: 'A ¥1.00 10分钟 生效中' },
    { text: 'B ¥2.00 10分钟 生效中' },
  ], '10分钟');
  check('红包作废 多条且档位不唯一：停止，不盲撤', r3.action === 'stop' && /请人工核对/.test(r3.reason), r3);
  const r4 = selectVoidTarget([{ text: 'A' }, { text: 'B' }], '');
  check('红包作废 档位为空无法判定：停止', r4.action === 'stop', r4);
  const r5 = selectVoidTarget([{ text: 'A' }, { text: 'B' }], '30分钟');
  check('红包作废 档位都不命中：停止（绝不退化成撤第一条）', r5.action === 'stop', r5);
}
{
  check('红包作废 档位模式命中带空格写法', durationTierPattern('10分钟').test('10 分钟') === true);
  check('红包作废 档位模式不误命中其它档位', durationTierPattern('10分钟').test('20分钟') === false);
  check('红包作废 小时档位按小时匹配', durationTierPattern('1小时').test('1小时') === true);
  check('红包作废 读不出单位的档位返回 null（不可判定）', durationTierPattern('abc') === null);
}

// 投放替身：可编排「作废前/后的生效中列表」「点确定后的列表」
function rpPage({ activeBefore = [], activeAfter, targetRowText = '首格 ¥5.88 100个 未生效',
  voidConfirm = null, confirmStaysOpen = false, rowsUnreadable = 0,
  // 作废是否真的生效：false 模拟「确认弹窗点过但列表原样不动」（真实失败场景）
  voidTakesEffect = true, duration = '10分钟', activeAfterUnreadable = 0,
  // `direct`：不做作废（无生效行）；`before`：基线快照那次读取抛错；
  // `afterVoid`：作废确认之后那次读取抛错（iframe 重载 / 表格重渲染）
  listThrow = null } = {}) {
  const order = [];
  let confirmed = false;
  let voidDone = false;
  let voidOpened = false;
  let deployOpened = false;
  let activeReads = 0;
  const durationTier = () => durationTierPattern(duration);
  const row = (text, extra = {}) => ({
    textContent: async () => text,
    $: async (sel) => (sel.includes('作废') && extra.withVoid ? { click: async () => { order.push('void-click'); voidOpened = true; } } : null),
    // 首格 = 身份：键靠它，缺了就只剩下 '?'（真相里的 td[0] 是红包名）
    $$: async (sel) => (sel === 'td' && text ? [{ textContent: async () => String(text).split(' ')[0] }] : []),
  });
  const target = {
    textContent: async () => targetRowText,
    $$: async (sel) => (sel === 'td' ? [{ textContent: async () => '首格' }] : []),
    $: async (sel) => (sel.includes('投放') ? { click: async () => { order.push('deploy'); deployOpened = true; } } : null),
  };
  // 真实页面里两个不可逆确认按钮都在 .auxo-modal-content 内：
  // 生产代码现在只在「可见且像红包操作」的模态里找，替身必须复刻这个结构。
  const modalBox = (bodyText, buttonText, onClick) => ({
    isVisible: async () => true,
    textContent: async () => bodyText,
    $$: async (sel) => (sel === 'button' ? [{
      textContent: async () => buttonText,
      isDisabled: async () => false,
      click: onClick,
    }] : []),
  });
  const page = {
    order,
    isClosed: () => false,
    async waitForSelector(sel) {
      if (sel === RED_PACKET_SELECTORS.openButton) return { getAttribute: async () => null, click: async () => order.push('open') };
      if (sel === RED_PACKET_SELECTORS.shopTab) return { click: async () => order.push('tab') };
      if (sel === RED_PACKET_SELECTORS.voidConfirm) {
        return voidConfirm ? { click: async () => { order.push('void-confirm'); voidDone = true; voidConfirm(); } } : null;
      }
      if (sel === RED_PACKET_SELECTORS.durationDropdown) return { click: async () => order.push('dropdown') };
      if (sel === RED_PACKET_SELECTORS.durationOption('10分钟')) return { click: async () => order.push('option') };
      if (sel === RED_PACKET_SELECTORS.confirmButton) {
        if (confirmed && confirmStaysOpen) return { click: async () => {} };
        if (confirmed) return null;
        return { click: async () => { order.push('confirm'); confirmed = true; } };
      }
      return null;
    },
    async $$(sel) {
      if (sel === RED_PACKET_SELECTORS.modalContainer) {
        // 作废确认框：点过作废后出现（voidConfirm 为 null 表示平台无确认弹窗）
        if (voidOpened && !voidDone && typeof voidConfirm === 'function') {
          return [modalBox('确认作废该红包？作废后不可恢复', '作废', async () => { order.push('void-confirm'); voidDone = true; voidConfirm(); })];
        }
        // 投放设置弹窗：点过投放后出现；confirmStaysOpen 时确认后仍留着
        if (deployOpened && (!confirmed || confirmStaysOpen)) {
          return [modalBox('店铺红包 投放设置 限时领取', '确定', async () => { order.push('confirm'); confirmed = true; })];
        }
        return [];
      }
      if (sel === RED_PACKET_SELECTORS.activeRows) {
        activeReads++;
        if (listThrow === 'before' && activeReads === 1) throw new Error('renderer/iframe reloaded');
        if (listThrow === 'afterVoid' && voidDone && !confirmed) throw new Error('renderer/iframe reloaded');
        // 作废确认点过后：生效则被作废的那条不再出现；未生效则列表原样不动。
        // 只移除「第一个含生效中」的行——用例里唯一目标都在首位或由档位唯一命中。
        let list = activeBefore;
        if (voidDone && voidTakesEffect) {
          // 与生产同口径：唯一则删该条，多条则删档位唯一命中的那条
          const cands = activeBefore.filter(t => /生效中/.test(t));
          const tier = durationTier();
          const matches = cands.filter(t => tier ? tier.test(t) : false);
          const victim = cands.length === 1 ? cands[0] : (matches.length === 1 ? matches[0] : null);
          if (victim) {
            let removed = false;
            list = activeBefore.filter((t) => {
              if (!removed && t === victim) { removed = true; return false; }
              return true;
            });
          }
        }
        // 点确定之后的列表（用于「投放是否新增生效行」的判据）
        if (confirmed && activeAfter !== undefined) list = activeAfter;
        const afterUnreadable = confirmed ? activeAfterUnreadable : 0;
        const handles = list.map(t => row(t, { withVoid: true }));
        for (let i = 0; i < rowsUnreadable; i++) handles.push(row(null));
        for (let i = 0; i < afterUnreadable; i++) handles.push(row(null));
        return handles;
      }
      if (sel === 'tr.auxo-table-row') return [target];
      return [];
    },
    async $(sel) {
      // 回读确认弹窗是否真关掉：confirmStaysOpen=true 模拟「弹窗没关」的假成功陷阱
      if (sel === RED_PACKET_SELECTORS.confirmButton) return confirmed && confirmStaysOpen ? {} : null;
      return null;
    },
  };
  return page;
}

{
  // 三条生效中、档位无法唯一判定：一条都不许作废，且不许进入投放
  const page = rpPage({
    activeBefore: ['A ¥1.00 10分钟 生效中', 'B ¥2.00 10分钟 生效中', 'C ¥3.00 5分钟 生效中'],
  });
  let notified = 0;
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified++; },
  });
  check('红包作废 多条生效中无法唯一判定时失败', r.ok === false && /无法按本次档位/.test(r.error.message), r.error?.message);
  check('红包作废 停止发生在作废之前：零作废点击', page.order.filter(x => x === 'void-click' || x === 'void-confirm').length === 0, page.order);
  check('红包作废 停止时不继续投放', page.order.includes('deploy') === false, page.order);
  check('红包作废 停止时不误报不可逆', notified === 0, notified);
}
{
  // 两条生效中、档位唯一：只撤那一条（旧实现会把两条都撤掉）
  let confirmedList = null;
  const page = rpPage({
    activeBefore: ['A ¥1.00 20分钟 生效中', 'B ¥2.00 10分钟 生效中'],
    activeAfter: ['A ¥1.00 20分钟 生效中', '首格 ¥5.88 100个 生效中'],
    voidConfirm: () => { confirmedList = true; },
  });
  let notified = 0;
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified++; },
  });
  check('红包作废 档位唯一时只作废一条', r.ok === true && r.value.voided === 1, r.error?.message || r.value);
  check('红包作废 只出现一次作废点击与一次作废确认',
    page.order.filter(x => x === 'void-click').length === 1 && page.order.filter(x => x === 'void-confirm').length === 1,
    page.order);
  check('红包作废 回读到新增生效行才算成功', r.ok === true && r.value.activeCount === 2, r.value);
}
{
  // 唯一一条生效中（无档位歧义）：撤它，不能因为"档位不命中"就撤成别的
  const page = rpPage({
    activeBefore: ['唯一 ¥1.00 5分钟 生效中'],
    activeAfter: ['首格 ¥5.88 100个 生效中'],
    voidConfirm: () => {},
  });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 唯一候选按该条作废（不受档位影响）', r.ok === true && r.value.voided === 1, r.error?.message || r.value);
}
{
  // 作废后没有确认弹窗，且该行仍为生效中 ⇒ 作废失败，必须停
  let voidClicked = 0;
  const stillActive = ['旧 ¥1.00 10分钟 生效中', '旧 ¥1.00 10分钟 生效中'];
  const page = rpPage({ activeBefore: ['旧 ¥1.00 10分钟 生效中'], activeAfter: stillActive, voidConfirm: null });
  // 让 page.$$ 恒返回原列表，模拟「点击作废后该行仍是生效中」
  const orig$$ = page.$$.bind(page);
  page.$$ = async (sel) => (sel === RED_PACKET_SELECTORS.activeRows
    ? [{ textContent: async () => '旧 ¥1.00 10分钟 生效中',
        $: async (s) => (s.includes('作废') ? { click: async () => { voidClicked++; } } : null),
        $$: async () => [] }]
    : orig$$(sel));
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 无确认弹窗且该行仍生效 ⇒ 报作废失败', r.ok === false && /作废失败/.test(r.error.message), r.error?.message);
  check('红包作废 作废失败时不继续投放', page.order.includes('deploy') === false, page.order);
}
{
  // 作废后没有确认弹窗，但该行确实消失 ⇒ 认作废成功（平台点击即生效）
  const page = rpPage({
    activeBefore: ['旧 ¥1.00 10分钟 生效中'],
    activeAfter: ['首格 ¥5.88 100个 生效中'],
    voidConfirm: null,
  });
  // 作废点击后列表就该变了：用 confirmed 标志模拟
  let voidDone = false;
  const orig$$ = page.$$.bind(page);
  const activeRow = {
    textContent: async () => '旧 ¥1.00 10分钟 生效中',
    $: async () => ({ click: async () => { voidDone = true; } }),
    $$: async (sel) => (sel === 'td' ? [{ textContent: async () => '旧' }] : []),
  };
  const newRow = {
    textContent: async () => '首格 ¥5.88 100个 生效中',
    $: async () => null,
    $$: async (sel) => (sel === 'td' ? [{ textContent: async () => '首格' }] : []),
  };
  page.$$ = async (sel) => {
    if (sel === RED_PACKET_SELECTORS.activeRows) return voidDone ? [newRow] : [activeRow];
    return orig$$(sel);
  };
  let notified = 0;
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified++; },
  });
  check('红包作废 无确认弹窗但行已消失 ⇒ 作废成功并继续', r.ok === true && r.value.voided === 1, r.error?.message || r.value);
  check('红包作废 行已消失才算不可逆，且只上报一次', notified === 1, notified);
}
{
  // ===== 第三轮复核实证过的残余路径（全部先红后修） =====
  // 基线那次 $$ 返回空列表但**不抛错**（面板刚打开、表还没渲染完），而实际已有别人的生效红包。
  // 旧判据「基线外出现任何新键」会把那条旧行算成本次新增 → 假成功，且一条都没作废（名额没腾）。
  const page = rpPage({
    activeBefore: ['别人 ¥2.00 50个 生效中'],
    activeAfter: ['别人 ¥2.00 50个 生效中'],
    baselineEmptyOnce: true,
  });
  // activeBefore 只在非首次读取时出现：模拟「第一次读到空、之后才渲染出旧行」
  const origR1 = page.$$.bind(page);
  let readsR1 = 0;
  page.$$ = async (sel) => {
    if (sel !== RED_PACKET_SELECTORS.activeRows) return origR1(sel);
    readsR1++;
    if (readsR1 <= 2) return []; // 基线与基线重读都读到空
    return [{ textContent: async () => '别人 ¥2.00 50个 生效中', $: async () => null,
      $$: async (s) => (s === 'td' ? [{ textContent: async () => '别人' }] : []) }];
  };
  let notifiedR1 = 0;
  const rR1 = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, readbackTimeoutMs: 0, baselineRecheckMs: 0,
    onIrreversible: () => { notifiedR1++; },
  });
  check('红包作废 基线假空（读到空但实际有旧行）不得报成功',
    rR1.ok === false, rR1.error?.message || rR1.value);
  check('红包作废 失败原因为「未确认」而非成功', /未确认/.test(rR1.error?.message || ''), rR1.error?.message);
}
{
  // 唯一旧行在基线时首格读不到（td 抛错）→ '?'；作废后/回读时读到真首格。
  // 事实：作废没生效、投放也没生效，列表始终只有那一条旧行。旧判据会因「键变新」报成功。
  const page = rpPage({ activeBefore: ['甲 ¥2.00 100个 生效中'], activeAfter: ['甲 ¥2.00 100个 生效中'], voidConfirm: () => {} });
  const origS = page.$$.bind(page);
  let readsS = 0;
  page.$$ = async (sel) => {
    if (sel !== RED_PACKET_SELECTORS.activeRows) return origS(sel);
    readsS++;
    const tdOk = readsS > 1; // 基线那次 td 读不到
    return [{ textContent: async () => '甲 ¥2.00 100个 生效中',
      $: async (s) => (s.includes('作废') ? { click: async () => {} } : null),
      $$: async (s) => { if (s !== 'td') return []; if (!tdOk) throw new Error('td fail'); return [{ textContent: async () => '甲' }]; } }];
  };
  const rS = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, readbackTimeoutMs: 0, baselineRecheckMs: 0,
  });
  check('红包作废 首格可读性漂移出的「新键」不算本次新增',
    rS.ok === false && /未确认/.test(rS.error?.message || ''), rS.error?.message || rS.value);
}
{
  // 基线可读 → 回读同一旧行首格读不到。旧行不该被认成新增。
  const page = rpPage({ activeBefore: ['甲 ¥2.00 100个 生效中'], activeAfter: ['甲 ¥2.00 100个 生效中'], voidConfirm: () => {} });
  const origP = page.$$.bind(page);
  let readsP = 0;
  page.$$ = async (sel) => {
    if (sel !== RED_PACKET_SELECTORS.activeRows) return origP(sel);
    readsP++;
    const tdOk = readsP <= 2; // 回读那一刻读不到首格
    return [{ textContent: async () => '甲 ¥2.00 100个 生效中',
      $: async (s) => (s.includes('作废') ? { click: async () => {} } : null),
      $$: async (s) => { if (s !== 'td') return []; if (!tdOk) throw new Error('td fail'); return [{ textContent: async () => '甲' }]; } }];
  };
  const rP = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, readbackTimeoutMs: 0, baselineRecheckMs: 0,
  });
  // 作废回读若先判「作废未生效」，那也是正确的保守停止；此处只要求不报成功。
  // 作废回读若先判「作废未生效/作废失败」，都是正确的保守停止；此处只要求不报成功。
  check('红包作废 回读时首格读不到不改判成新增',
    rP.ok === false && /未确认|作废未生效|作废失败/.test(rP.error?.message || ''), rP.error?.message || rP.value);
}
{
  // 旧行在基线时还不含「生效中」（被过滤），回读窗口内变成「生效中」。这不是本次投放的结果。
  const page = rpPage({ activeBefore: ['甲 ¥2.00 100个 未生效'], activeAfter: ['甲 ¥2.00 100个 生效中'] });
  const rQ = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, readbackTimeoutMs: 0, baselineRecheckMs: 0,
  });
  check('红包作废 别的行状态翻转成生效中，不算本次投放成功',
    rQ.ok === false || /未确认/.test(rQ.error?.message || ''), { ok: rQ.ok, err: rQ.error?.message });
}
{
  // 档位正则跨列假阳性。20分钟的红包配「10分钟前更新」，本次 10分钟 时不得判为唯一目标。
  const r3c = selectVoidTarget([
    { text: 'A ¥1.00 20分钟 生效中 10分钟前更新' },
    { text: 'B ¥2.00 20分钟 生效中' },
  ], '10分钟');
  check('红包作废 档位不得命中「N分钟前更新」这类时间描述', r3c.action === 'stop', r3c);
  check('红包作废 档位仍命中真实时长', rowTierMatches('¥5.88 100个 10分钟 生效中', '10分钟') === true);
  check('红包作废 档位不命中剩余时间描述', rowTierMatches('¥5.88 剩余10分钟 生效中', '10分钟') === false);
}
{
  // 站内防御：待作废目标必须带稳定键。缺键时基线无法精确移除，会把同键重投误判成旧行。
  // readActiveRows 一定会给 key，所以这里直接驱动纯函数防线：把候选的 key 抹掉。
  const noKey = rpPage({ activeBefore: ['A ¥1.00 10分钟 生效中'], voidConfirm: () => {} });
  const saved = [];
  const origAll = noKey.$$.bind(noKey);
  noKey.$$ = async (sel) => {
    if (sel !== RED_PACKET_SELECTORS.activeRows) return origAll(sel);
    const rows = await origAll(sel);
    // 模拟上游构造变化：行对象不再带 key
    saved.push(rows);
    return rows;
  };
  // 直接测生产防线本身：构造一个没有 key 的选目标结果走同一条守卫
  const { selectVoidTarget } = await import('../miniapp/node/lib/red-packet.mjs');
  const bareChoice = selectVoidTarget([{ text: 'A ¥1.00 10分钟 生效中' }], '10分钟');
  check('红包作废 纯函数对裸候选不编造 key',
    bareChoice.action === 'void' && typeof bareChoice.target?.key !== 'string',
    { action: bareChoice.action, key: bareChoice.target?.key });
  // 生产侧防御必须真的拦住缺键目标。readActiveRows 恒给 key，所以无法用端到端替身造出缺键，
  // 这里改为源码级看守：只要守卫被删掉，这条就红（原先那条断言恒真，等于没有看守）。
  // 只在源码里找「typeof <变量> !== 'string'」这一形状，不写死变量名（占位符可能被替换）
  check('红包作废 缺键守卫存在（源码级，防删除）',
    /typeof\s+(choice\.target\.\w+|<\w+>)\s*!==\s*'string'/.test(readFileSync(RED_PACKET_SRC, 'utf8')),
    '守卫缺失');
}
{
  // 作废前有生效行读不到文本：无法快照基线 ⇒ 作废前停止
  const page = rpPage({ activeBefore: ['A ¥1.00 生效中'], rowsUnreadable: 1 });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 生效行读不到文本时作废前停止', r.ok === false && /读不到文本/.test(r.error.message), r.error?.message);
  check('红包作废 读不到文本时零作废点击', page.order.filter(x => x === 'void-click').length === 0, page.order);
}
{
  // 回归（独立探针实证过的真实漏洞）：作废确认弹窗点过，但列表原样不动（作废没生效），
  // 投放后也没有任何新增生效行。旧实现在此返回 ok:true——因为「作废假定成功」把基线减 1，
  // 回读时行数 2 > 基线 1 就判成「净增」。必须报「作废未生效」并停止。
  const page = rpPage({
    activeBefore: ['A ¥1.00 20分钟 生效中', 'B ¥2.00 10分钟 生效中'],
    voidConfirm: () => {},
    voidTakesEffect: false,
  });
  let notified = 0;
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified++; },
  });
  check('红包作废 作废未生效（列表原样不动）⇒ 必须失败', r.ok === false && /作废未生效/.test(r.error.message), r.error?.message || r.value);
  check('红包作废 作废未生效时不再继续投放', page.order.includes('deploy') === false, page.order);
  check('红包作废 作废未生效时报出的是作废而非假投放成功',
    r.ok === false && /人工核对/.test(r.error?.message || ''), r.error?.message || { ok: r.ok, value: r.value });
  check('红包作废 作废未生效时不可逆已如实上报（确认确实点过）', notified === 1, notified);
}
{
  // 回读阶段的 list-error 分支：只有「点确定之后」的读取抛错。
  // 基线与作废段都正常，所以这条只能落在 waitForNewActiveRow 的 listError 拦截上。
  const page = rpPage({ activeBefore: ['旧 ¥1.00 10分钟 生效中'], activeAfter: [], voidConfirm: () => {} });
  const origL = page.$$.bind(page);
  let confirmedL = false;
  // 生产代码现在从「投放设置模态」里找确定按钮（容器限定，不再全页回退）：
  // 这里在模态按钮外面包一层，点过确定之后让 activeRows 读取抛错，模拟表格重载。
  page.$$ = async (sel) => {
    if (sel === RED_PACKET_SELECTORS.activeRows && confirmedL) throw new Error('renderer reloaded');
    const boxes = await origL(sel);
    if (sel !== RED_PACKET_SELECTORS.modalContainer) return boxes;
    return boxes.map((box) => ({
      isVisible: box.isVisible,
      textContent: box.textContent,
      $$: async (s) => {
        const buttons = await box.$$(s);
        return buttons.map((b) => ({
          textContent: b.textContent,
          isDisabled: b.isDisabled,
          click: async () => {
            const text = await b.textContent();
            await b.click();
            if (text === '确定') confirmedL = true;
          },
        }));
      },
    }));
  };
  const rL = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, readbackTimeoutMs: 0, baselineRecheckMs: 0,
  });
  check('红包作废 回读阶段读取失败不得报成功',
    rL.ok === false && /回读「生效中」列表失败/.test(rL.error?.message || ''), rL.error?.message || rL.value);
}
{
  // 回归（小规模只读探针实证过）：读取失败被吞成「列表为空」→ 空基线 → 投放后任何旧行都算新增。
  // 基线快照那次 $$ 抛错必须停止，绝不当成「没有生效行」。
  const page = rpPage({ activeBefore: [], listThrow: 'before' });
  let notified = 0;
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified++; },
  });
  check('红包作废 基线快照读取失败 ⇒ 停止，不当作空基线',
    r.ok === false && /无法快照投放前的基线/.test(r.error.message), r.error?.message || r.value);
  check('红包作废 基线读取失败时零投放', page.order.includes('deploy') === false, page.order);
  check('红包作废 基线读取失败时不误报不可逆', notified === 0, notified);
}
{
  // 回归：作废确认之后那次读取抛错 → 旧代码被吞成 [] → 判「该行已消失」→ 假成功并继续投放
  const page = rpPage({
    activeBefore: ['A ¥1.00 20分钟 生效中', 'B ¥2.00 10分钟 生效中'],
    voidConfirm: () => {},
    listThrow: 'afterVoid',
  });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 作废后读取列表失败 ⇒ 报作废未确认并停止',
    r.ok === false && /作废结果未确认/.test(r.error.message), r.error?.message || r.value);
  check('红包作废 作废后读取失败时不再投放', page.order.includes('deploy') === false, page.order);
}
{
  // 档位正则必须有数字边界：'10分钟' 不得命中 '110分钟'，否则会把另一档位的红包误撤
  const p10 = durationTierPattern('10分钟');
  check('红包作废 档位不误命中 110分钟', p10.test('A ¥1.00 110分钟 生效中') === false, p10);
  check('红包作废 档位仍命中 10分钟', p10.test('B ¥2.00 10分钟 生效中') === true, p10);
  const p1h = durationTierPattern('1小时');
  check('红包作废 小时档位不误命中 11小时', p1h.test('A ¥1.00 11小时 生效中') === false, p1h);
  check('红包作废 小时档位仍命中 1小时', p1h.test('B ¥2.00 1小时 生效中') === true, p1h);
}
{
  // 误撤场景端到端：列表里是一条 110分钟 + 一条 20分钟，本次 10分钟 谁都不该撤 ⇒ 停止
  const page = rpPage({
    activeBefore: ['A ¥1.00 110分钟 生效中', 'B ¥2.00 20分钟 生效中'],
    voidConfirm: () => {},
  });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 无唯一命中时不会因正则误匹配而误撤', r.ok === false && /无法按本次档位/.test(r.error.message), r.error?.message || r.value);
  check('红包作废 误匹配场景下零作废点击', page.order.filter(x => x === 'void-click').length === 0, page.order);
}
{
  // 旧实现的「点完确定只 nap(500) 就报成功」：确认弹窗没关也必须如实失败
  const page = rpPage({ activeAfter: ['首格 ¥5.88 100个 生效中'], confirmStaysOpen: true });
  let notified = 0;
  const r = await performSendRedPacket(page, {
    duration: '10分钟', expectation: EXP, sleep: noSleep, onIrreversible: () => { notified++; },
  });
  check('红包作废 确认弹窗未关闭 ⇒ 不报成功', r.ok === false && /未确认/.test(r.error.message), r.error?.message);
  check('红包作废 未确认时点名需人工核对 + 已不可逆',
    r.ok === false && /人工核对/.test(r.error?.message || '') && /不可逆/.test(r.error?.message || ''),
    r.error?.message || { ok: r.ok, value: r.value });
  check('红包作废 未确认时已上报不可逆', notified === 1, notified);
}
{
  // 点完确定但回读不到新增生效行（审核中/下架）：必须失败，不能报 ok
  // 作废走确认弹窗那一支（作废成功，基线减 1），但投放后列表里始终没有新增的生效行。
  const page = rpPage({
    activeBefore: ['旧 ¥1.00 10分钟 生效中'],
    activeAfter: [], // 点确定后列表无任何生效行 ⇒ 没有可认的「本次新增」
    voidConfirm: () => {},
  });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 回读不到新增生效行 ⇒ 不报成功', r.ok === false && /未确认/.test(r.error.message), r.error?.message);
  check('红包作废 回读失败原因是超时未新增', /回读窗口内未出现/.test(r.error?.message || ''), r.error?.message);
}
{
  // 回读阶段（而非作废前）有行读不到文本：无法判定新增，不能靠"见到生效中"报成功。
  // 作废前基线必须干净（rowsUnreadableBefore=0），只在点确定后的列表里塞一条读不到的行，
  // 这样断言才真正落在回读路径上——旧写法 rowsUnreadable 会让作废前的基线检查先失败，
  // 名字说回读、实际走作废前，属归因错位。
  const page = rpPage({
    activeBefore: ['旧 ¥1.00 10分钟 生效中'],
    voidConfirm: () => {},
    activeAfterUnreadable: 1,
  });
  const r = await performSendRedPacket(page, { duration: '10分钟', expectation: EXP, sleep: noSleep });
  check('红包作废 回读阶段有行读不到文本 ⇒ 不报成功',
    r.ok === false && /回读时有 .* 条生效中行读不到文本/.test(r.error.message), r.error?.message || r.value);
  check('红包作废 回读读不到文本时确实点了确定（证明是回读阶段失败）',
    page.order.includes('confirm') === true, page.order);
}
{
  // 回读纯函数直测：基线身份 + 数量净增两条判据
  const mk = (texts) => ({
    isClosed: () => false,
    async $$(sel) {
      if (sel !== RED_PACKET_SELECTORS.activeRows) return [];
      return texts.map(t => {
        // 首格 = 身份（示例行文本形如 'A ¥1 生效中'，首格取 'A'）；没有 '|' 前缀时用 '?'
        const first = /^([^s¥￥]+)/.exec(String(t));
        const cell = first ? first[1] : '?';
        return {
          textContent: async () => t,
          $$: async (s) => (s === 'td' ? [{ textContent: async () => cell }] : []),
          $: async () => null,
        };
      });
    },
  });
  // 基线用「行身份键」而不是整行文本：键 = 身份(首格) + 金额 + 份数。
  // 这里按真实结构给行造首格（td[0]=身份），身份不从整行文本回退。
  const keyOf = (text, firstCell) => rowKeyOf(text, firstCell || '?');
  const kA = keyOf('A ¥1 生效中', 'A');
  const a = await waitForNewActiveRow(mk(['A ¥1 生效中']), { baselineKeys: new Set([kA]), timeoutMs: 0 });
  check('红包作废 回读：无新增则不认成功', a.ok === false && a.reason === 'timeout', a);
  const b = await waitForNewActiveRow(mk(['A ¥1 生效中', 'B ¥2 生效中']), { baselineKeys: new Set([kA]), timeoutMs: 0 });
  check('红包作废 回读：出现新身份即成功', b.ok === true, b);
  const c = await waitForNewActiveRow(mk(['A ¥1 生效中', 'A ¥1 生效中']), { baselineKeys: new Set([kA]), timeoutMs: 0 });
  check('红包作废 回读：同键仅数量净增不认成功', c.ok === false && c.reason === 'timeout', c);
  // 「生效中 已作废」是状态后缀，不是新的生效行。若当成新行，会把
  // 「作废生效了、投放没生效」误判成投放成功（只读探针实测过）。
  // 真看守：基线**不含**这一行（模拟「作废后行仍在，但只是加了状态后缀」）。
  // 若「已作废」的排除被删掉，这行的键就会是「基线外的新键」→ ok:true；
  // 排除在时它被过滤掉 → 仍 timeout。这样删排除的突变必然变红。
  const d = await waitForNewActiveRow(mk(['旧 ¥1 生效中 已作废']), {
    baselineKeys: new Set([]), timeoutMs: 0,
  });
  check('红包作废 回读：带「已作废」后缀的行不算新增生效行', d.ok === false && d.reason === 'timeout', d);
  // 动态列变化（追加领取进度）不得被当成新行：这正是整行文本比对的老毛病
  const e = await waitForNewActiveRow(mk(['A ¥1 已领取 3/100 生效中']), { baselineKeys: new Set([kA]), timeoutMs: 0 });
  check('红包作废 回读：同身份金额份数但动态列变化，不算新增', e.ok === false && e.reason === 'timeout', e);
  check('红包作废 行身份键忽略动态列',
    keyOf('A ¥1 已领取 3/100 生效中', 'A') === kA,
    { dyn: keyOf('A ¥1 已领取 3/100 生效中', 'A'), base: kA });
  // 空串同样是「读不到」，不能当成「该行已消失」。
  // 若当成已消失，作废回读会把「作废没生效」判成成功（只读探针实证过）。
  const f = await waitForNewActiveRow({
    isClosed: () => false,
    async $$(sel) {
      if (sel !== RED_PACKET_SELECTORS.activeRows) return [];
      return [{ textContent: async () => '   ', $$: async () => [], $: async () => null }];
    },
  }, { baselineKeys: new Set([kA]), timeoutMs: 0 });
  check('红包作废 回读：行文本为空白串算读不到，不认成功',
    f.ok === false && f.reason === 'unreadable', f);
  // 首格读不到时不许回退成「整行前 N 字」：动态列一变就会把同一行算成新行。
  // 此时应保守地不认新增（超时失败交人工），而不是报成功。
  const noCell = (dyn) => ({
    isClosed: () => false,
    async $$(sel) {
      if (sel !== RED_PACKET_SELECTORS.activeRows) return [];
      return [{
        textContent: async () => 'A ¥1 ' + dyn + ' 生效中',
        $$: async () => [], // 首格读不到
        $: async () => null,
      }];
    },
  });
  const g1 = await waitForNewActiveRow(noCell(''), { baselineKeys: new Set([keyOf('A ¥1 生效中', '?')]), timeoutMs: 0 });
  check('红包作废 回读：首格读不到且文本变化不算新增（保守失败）',
    g1.ok === false && g1.reason === 'timeout', g1);
}

// =========================================================================
// 发送回读：读不到输入框内容不得继续发送
// =========================================================================
const commentPage = ({ fillValue = '内容', readThrows = false, clearOnSend = true, submitDisabled = false } = {}) => {
  const state = { value: '', sends: 0 };
  const ta = {
    isVisible: async () => true,
    fill: async (v) => { state.value = v; },
    inputValue: async () => { if (readThrows) throw new Error('inputValue 失败'); return state.value; },
    press: async () => { state.sends++; },
    dispatchEvent: async () => {},
  };
  const btn = { isDisabled: async () => submitDisabled, dispatchEvent: async () => { state.sends++; if (clearOnSend) state.value = ''; } };
  const page = {
    isClosed: () => false,
    async $(sel) {
      if (sel.includes('textarea')) return ta;
      if (sel.includes('inputSuffix') || sel.includes('commentSubmit')) return btn;
      return null;
    },
  };
  return { page, state };
};
{
  const { page, state } = commentPage({ readThrows: true });
  const r = await postComment(page, '读不到内容');
  check('发送回读 读不到输入框内容 ⇒ 失败', r.ok === false, r.error?.message);
  check('发送回读 失败原因明确为不能确认发送结果',
    r.ok === false && /不能确认发送结果/.test(r.error?.message || ''), r.error?.message || { ok: r.ok });
  check('发送回读 读不到内容时一次都没点发送', state.sends === 0, state.sends);
  check('发送回读 失败不是「未确认」（本次根本没发）', isSendUnconfirmed(r.error) === false, r.error?.name);
}
{
  // 旧实现方向反了：written === null 会跳过校验继续发送
  // 这条用「读到内容但被平台改写」对照，确保修复没有把正常校验路径带坏
  const { page, state } = commentPage({ fillValue: '被平台改写' });
  const ta = await page.$('textarea');
  ta.fill = async () => { /* 不写入，读回仍是空 */ };
  const r = await postComment(page, '目标内容');
  check('发送回读 读到但不一致 ⇒ 仍然拒绝发送', r.ok === false && state.sends === 0, r.error?.message);
}
{
  const { page, state } = commentPage();
  const r = await postComment(page, '正常内容');
  check('发送回读 读到且一致 ⇒ 正常发送', r.ok === true && state.sends === 1, r.error?.message);
}

// =========================================================================
// 置顶回读：置顶必须回读勾选态，只有状态真变化才算成功
// =========================================================================
const pinPage = ({ pinState = 'unchecked', pinChangesOnClick = true, pinReadThrows = false, readThrowsOnInput = false } = {}) => {
  const st = { checked: pinState === 'checked', clicks: 0, labelClicks: 0 };
  const label = {
    dispatchEvent: async () => { st.labelClicks++; if (pinChangesOnClick) st.checked = !st.checked; },
    evaluate: async () => {
      if (pinReadThrows) throw new Error('读不到置顶态');
      return { checked: st.checked, signature: (st.checked ? 'true' : 'false') + '|cls|a|p' };
    },
  };
  const state = { value: '', sends: 0 };
  const ta = {
    isVisible: async () => true,
    fill: async (v) => { state.value = v; },
    inputValue: async () => { if (readThrowsOnInput) throw new Error('x'); return state.value; },
    press: async () => { state.sends++; },
    dispatchEvent: async () => {},
  };
  const btn = { isDisabled: async () => false, dispatchEvent: async () => { state.sends++; state.value = ''; } };
  const page = {
    isClosed: () => false,
    async $(sel) {
      if (sel.startsWith('#input-comment-block-id label') || sel === 'label.pin-top-label') return label;
      if (sel.includes('textarea')) return ta;
      if (sel.includes('inputSuffix') || sel.includes('commentSubmit')) return btn;
      return null;
    },
  };
  return { page, st, state };
};
{
  // 已勾选：重试不得反点，且如实报 pinned=true
  const { page, st } = pinPage({ pinState: 'checked' });
  const r = await postComment(page, '带置顶的重试发言', { pinTop: true, pinTimeoutMs: 50 });
  check('置顶回读 已勾选时不再点击（重试不反点）', st.labelClicks === 0, st.labelClicks);
  check('置顶回读 已勾选如实报 pinned=true', r.ok === true && r.value === true, r.value);
}
{
  // 未勾选：点一次，状态真变化 ⇒ pinned=true
  const { page, st } = pinPage({ pinState: 'unchecked', pinChangesOnClick: true });
  const r = await postComment(page, '首次置顶发言', { pinTop: true, pinTimeoutMs: 50 });
  check('置顶回读 未勾选时点击一次', st.labelClicks === 1, st.labelClicks);
  check('置顶回读 状态真变化才算置顶成功', r.ok === true && r.value === true, r.value);
}
{
  // 点了但状态没变（控件失效）：不得声称置顶成功，但发言照常继续
  const { page, st, state } = pinPage({ pinState: 'unchecked', pinChangesOnClick: false });
  const r = await postComment(page, '点了没生效的置顶', { pinTop: true, pinTimeoutMs: 50 });
  check('置顶回读 点了但状态未变化 ⇒ pinned=false（不谎报置顶）', r.ok === true && r.value === false, r.value);
  check('置顶回读 置顶无法确认仍继续发送', state.sends === 1, state.sends);
}
{
  // 读不到当前勾选态：不点，也不声称置顶
  const { page, st } = pinPage({ pinReadThrows: true });
  const r = await postComment(page, '读不到置顶态', { pinTop: true, pinTimeoutMs: 50 });
  check('置顶回读 读不到勾选态时不点击', st.labelClicks === 0, st.labelClicks);
  check('置顶回读 读不到勾选态时 pinned=false', r.ok === true && r.value === false, r.value);
}
{
  // 不带 pinTop：完全不碰置顶控件
  const { page, st } = pinPage({ pinState: 'checked' });
  const r = await postComment(page, '普通一条');
  check('置顶回读 无 pinTop 不读也不点置顶', st.labelClicks === 0 && r.ok === true && r.value === false, { st, r: r.value });
}

console.log('SUMMARY', pass, 'passed,', fail, 'failed');
process.exit(fail === 0 ? 0 : 1);
