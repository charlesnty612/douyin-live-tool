// 配置备份（导出 / 导入）回归：白名单完整性、凭据零导出、原子导入、版本不匹配、
// 未知字段、往返一致、空配置、预览(dryRun)、运行中拒绝，以及 HTTP 路由与页面接线。
//
// 口径：只备份配置，不含 cookie / 登录态 / 令牌 / 账号凭据 / 本机路径 / 运行态。
// 白名单、schemaVersion 与字段校验的唯一事实源是 miniapp/node/lib/config-backup.mjs：
// 本文件既验证它的行为，也验证「新增配置字段必须归类」——漏归类会让 1.x 变红。
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { start } from '../miniapp/node/server.mjs';
import { DouyinDomain } from '../miniapp/node/lib/domain.mjs';
import { ok } from '../miniapp/node/lib/result.mjs';
import { clientSource } from './_client-source.mjs';
import {
  BACKUP_SCHEMA_VERSION, CONFIG_FIELDS, STATE_SECTIONS, FIELD_KIND,
  buildBackup, parseBackup, summarizeBackup, fieldByPath, preferenceFields,
} from '../miniapp/node/lib/config-backup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN_ROOT = ROOT;

let pass = 0;
const fails = [];
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));

const logger = { info() {}, warn() {}, error() {} };
const tmpDirs = [];
async function makeDomain(tag) {
  const dir = path.join(os.tmpdir(), 'dylt-cfgbak-' + tag + '-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  await fs.mkdir(dir, { recursive: true });
  tmpDirs.push(dir);
  const d = new DouyinDomain({ dataDir: dir, logger, emit() {}, agent: null });
  await d.init();
  return { d, dir };
}

// 记一次「配置的全部可持久化字段」：AI 走真实 aiSetConfig，账号作用域走真实 saveConfig，
// 所以这里取到的键集合来自生产写入路径，不是本文件手抄的清单。
const AI_FULL = {
  autoSend: true,
  model: { providerId: 'provider-x', modelId: 'model-y' },
  prompt: '直播助理提示词',
  triggerKeywords: ['价格', '多少钱'],
  excludeKeywords: ['广告'],
  keywordReply: [{ keyword: '库存', text: '库存还有 3 件', enabled: true }],
  perMinute: 8,
  maxConcurrent: 2,
};
const ACCOUNT_FULL = {
  popup: { loopMode: 'random', displayMs: 8000, gapMs: 0, goodsItems: [{ id: 101, name: '商品A' }], goodsSequences: [101] },
  comment: {
    messages: [{ content: '第一条', pinTop: true }, { content: '第二条' }],
    random: true, extraSpaces: false, scheduler: { interval: 7000 },
  },
  autoStart: { enabled: true, autoMessage: true, autoPopup: false, autoReply: true, replySource: 'compass' },
};
async function seedDomain(d) {
  d.state.accounts.push({ id: 's1', identity: 'talent', platform: 'douyin', name: '店铺一' });
  await d.saveConfig('talent', 's1', ACCOUNT_FULL);
  await d.aiSetConfig(AI_FULL);
  await d.publish();
}

// ===== 1) 白名单完整性：每个可持久化字段都必须归类 =====
{
  const { d } = await makeDomain('catalog');
  await seedDomain(d);

  const stateKeys = Object.keys(d.state).sort();
  const sectionKeys = STATE_SECTIONS.map((s) => s.key).sort();
  eq('1.1 state 顶层区块都在分类表里', stateKeys, sectionKeys);
  check('1.2 分类表没有多余区块', sectionKeys.every((k) => stateKeys.includes(k)), sectionKeys);

  const aiKeys = Object.keys(d.state.configs.ai).sort();
  const aiClassified = aiKeys.filter((k) => fieldByPath('ai', k));
  eq('1.3 configs.ai 的每个字段都已归类', aiKeys, aiClassified);

  const scopeCfg = d.state.configs['talent::s1'];
  eq('1.4 账号作用域只出现已登记的分组', Object.keys(scopeCfg).sort(), ['autoStart', 'comment', 'popup']);
  const deepKeys = (obj, prefix) => Object.entries(obj).flatMap(([k, v]) => {
    const p = prefix ? prefix + '.' + k : k;
    return v && typeof v === 'object' && !Array.isArray(v) ? deepKeys(v, p) : [p];
  });
  for (const group of Object.keys(scopeCfg)) {
    for (const p of deepKeys(scopeCfg[group], group)) {
      check('1.5 账号字段已归类：' + p, Boolean(fieldByPath('account', p)), p);
    }
  }

  // 前端提交的载荷形状：从真实表单收集器里解析键（新加字段没归类就会红）
  const clientSrc = clientSource();
  function sliceBraced(src, openIdx) {
    let depth = 0, inStr = null;
    for (let i = openIdx; i < src.length; i++) {
      const c = src[i];
      if (inStr) { if (c === '\\') { i++; continue; } if (c === inStr) inStr = null; continue; }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return i; }
    }
    return -1;
  }
  function objectPaths(src, openIdx, prefix) {
    const end = sliceBraced(src, openIdx);
    const out = [];
    let i = openIdx + 1, depth = 0, inStr = null, segStart = i;
    const segs = [];
    for (; i <= end; i++) {
      const c = src[i];
      if (inStr) { if (c === '\\') { i++; continue; } if (c === inStr) inStr = null; continue; }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      if ('{[('.includes(c)) { depth++; continue; }
      if ('}])'.includes(c)) { depth--; if (depth < 0) break; continue; }
      if ((c === ',' || i === end) && depth === 0) { segs.push([segStart, i]); segStart = i + 1; }
    }
    for (const [a, b] of segs) {
      const seg = src.slice(a, b);
      const m = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(seg);
      if (!m) continue;
      const key = m[1];
      const pathKey = prefix ? prefix + '.' + key : key;
      const valueStart = a + m[0].length;
      const valueText = src.slice(valueStart, b);
      if (/^\s*\{/.test(valueText)) out.push(...objectPaths(src, valueStart + valueText.indexOf('{'), pathKey));
      else out.push(pathKey);
    }
    return out;
  }
  const configPayload = (route) => {
    const idx = clientSrc.indexOf("api('" + route + "'");
    check('1.6 找到前端请求 ' + route, idx > 0);
    const cfgIdx = clientSrc.indexOf('config: {', idx);
    return objectPaths(clientSrc, clientSrc.indexOf('{', cfgIdx), '');
  };
  const aiIdx = clientSrc.indexOf('function aiConfig() {');
  check('1.7 找到前端 aiConfig()', aiIdx > 0);
  const aiClientKeys = objectPaths(clientSrc, clientSrc.indexOf('{', clientSrc.indexOf('return {', aiIdx)), '');
  const liveIdx = clientSrc.indexOf('function liveConfigFromForm() {');
  const liveClientKeys = objectPaths(clientSrc, clientSrc.indexOf('{', clientSrc.indexOf('return {', liveIdx)), '');

  const clientGroups = [
    ['ai', aiClientKeys],
    ['popup', configPayload('/api/popup/start')],
    ['comment', configPayload('/api/comment/start')],
    ['autoStart', liveClientKeys],
  ];
  for (const [group, keys] of clientGroups) {
    const scope = group === 'ai' ? 'ai' : 'account';
    check('1.8 ' + group + ' 前端载荷非空', keys.length > 0, keys);
    for (const key of keys) {
      const full = group === 'ai' ? key : group + '.' + key;
      check('1.9 前端字段已归类：' + full, Boolean(fieldByPath(scope, full)), full);
    }
  }

  const kinds = new Set(Object.values(FIELD_KIND));
  check('1.10 每个字段的 kind 合法', CONFIG_FIELDS.every((f) => kinds.has(f.kind)), CONFIG_FIELDS.filter((f) => !kinds.has(f.kind)));
  check('1.11 偏好字段都有类型与标签', preferenceFields('ai').concat(preferenceFields('account')).every((f) => f.type && f.label), CONFIG_FIELDS.filter((f) => f.kind === 'preference' && (!f.type || !f.label)));

  await d.runtime.dispose();
}

// ===== 2) 凭据与运行态零导出 =====
{
  const { d } = await makeDomain('creds');
  await seedDomain(d);
  // 塞进「凭据形状」的键与值：导出必须一个都不带
  const SECRET = 'LEAK_ME_COOKIE_TOKEN_SECRET_7f3a';
  Object.assign(d.state.configs.ai, {
    cookie: SECRET, apiKey: SECRET, password: SECRET,
    secret: SECRET, authorization: 'Bearer ' + SECRET,
  });
  Object.assign(d.state.configs['talent::s1'], { cookie: SECRET, token: SECRET, loginState: SECRET });
  Object.assign(d.state.configs['talent::s1'].comment, { token: SECRET, session: SECRET });
  Object.assign(d.state.configs['talent::s1'].popup, { sessionId: SECRET, deviceId: SECRET });
  d.state.runtime.lastError = SECRET;
  d.state.listenerState.recent = [{ content: SECRET, nick_name: '观众' }];
  d.state.accounts[0].name = SECRET;

  const backup = d.configBackupExport('talent').value;
  const text = JSON.stringify(backup);
  check('2.1 导出不含任何凭据值', !text.includes(SECRET), text.slice(0, 200));
  const forbidden = /"(cookie|token|session|sessionid|sessionId|password|passwd|secret|apikey|apiKey|authorization|credential|privatekey|privateKey|loginstate|loginState|deviceId)"/i;
  check('2.2 导出不含凭据形状的键名', !forbidden.test(text), (text.match(forbidden) || [])[0]);
  check('2.3 导出不含 accounts（账号标识）', !('accounts' in backup.data));
  check('2.4 导出不含 runtime（运行态）', !('runtime' in backup.data));
  check('2.5 导出不含 listenerState（评论流）', !('listenerState' in backup.data));
  check('2.6 AI 运行态字段不进导出', !('enabled' in backup.data.ai) && !('bind' in backup.data.ai) && !('sessionId' in backup.data.ai), Object.keys(backup.data.ai));
  check('2.7 商品队列（场次数据）不进导出', !('goodsItems' in (backup.data.configs['talent::s1'].popup || {})) && !('goodsSequences' in (backup.data.configs['talent::s1'].popup || {})), backup.data.configs['talent::s1'].popup);
  check('2.8 偏好字段仍然完整导出', ['autoSend', 'model', 'prompt', 'triggerKeywords', 'excludeKeywords', 'keywordReply', 'perMinute', 'maxConcurrent'].every((k) => k in backup.data.ai), Object.keys(backup.data.ai));

  await d.runtime.dispose();
}

// ===== 3) 信封形状：schemaVersion / exportedAt / data 三字段 =====
{
  const { d } = await makeDomain('envelope');
  await seedDomain(d);
  const backup = d.configBackupExport(null).value;
  eq('3.1 顶层恰好三个字段', Object.keys(backup).sort(), ['data', 'exportedAt', 'schemaVersion']);
  eq('3.2 schemaVersion 等于常量', backup.schemaVersion, BACKUP_SCHEMA_VERSION);
  check('3.3 exportedAt 是 ISO 时间', typeof backup.exportedAt === 'string' && !Number.isNaN(Date.parse(backup.exportedAt)) && /^\d{4}-\d{2}-\d{2}T/.test(backup.exportedAt), backup.exportedAt);
  check('3.4 data 只有 ai 与 configs', Object.keys(backup.data).sort().join(',') === 'ai,configs', Object.keys(backup.data));
  await d.runtime.dispose();
}

// ===== 4) 往返一致：导出 → 改坏 → 导入 → 再导出，与原件等价且达到不动点 =====
{
  const { d } = await makeDomain('roundtrip');
  await seedDomain(d);
  const b1 = d.configBackupExport('talent').value;
  await d.aiSetConfig({ prompt: '被改坏的提示词', perMinute: 1, keywordReply: [] });
  await d.saveConfig('talent', 's1', { popup: { loopMode: 'single', displayMs: 1, gapMs: 1 }, comment: { messages: [{ content: '临时话术' }] } });
  const imp = await d.configBackupImport('talent', b1);
  check('4.1 导入成功', imp.ok && imp.value.applied === true, imp.error?.message);
  const b2 = d.configBackupExport('talent').value;
  eq('4.2 往返后与原件等价（按导入归一化口径）', parseBackup(b2).value, parseBackup(b1).value);
  const imp2 = await d.configBackupImport('talent', b2);
  check('4.3 第二次导入仍成功', imp2.ok, imp2.error?.message);
  const b3 = d.configBackupExport('talent').value;
  eq('4.4 再导出达到不动点', b3.data, b2.data);
  await d.runtime.dispose();
}

// ===== 5) 版本不匹配：拒绝并说明，零写入 =====
{
  const { d } = await makeDomain('version');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  const before = JSON.stringify(d.state.configs);
  const future = { ...b, schemaVersion: BACKUP_SCHEMA_VERSION + 1 };
  const r = await d.configBackupImport('talent', future);
  check('5.1 高版本被拒', !r.ok && r.error?.code === 'BACKUP_VERSION_MISMATCH', r.error?.message);
  check('5.2 拒绝文案说明两个版本', r.error?.message.includes(String(BACKUP_SCHEMA_VERSION + 1)) && r.error?.message.includes(String(BACKUP_SCHEMA_VERSION)), r.error?.message);
  const old = { ...b, schemaVersion: BACKUP_SCHEMA_VERSION - 1 };
  const r2 = await d.configBackupImport('talent', old);
  check('5.3 低版本同样被拒', !r2.ok && r2.error?.code === 'BACKUP_VERSION_MISMATCH', r2.error?.message);
  const missing = { ...b }; delete missing.schemaVersion;
  const r3 = await d.configBackupImport('talent', missing);
  check('5.4 缺版本号被拒', !r3.ok && r3.error?.code === 'BACKUP_INVALID', r3.error?.message);
  eq('5.5 版本错误没有写入配置', JSON.stringify(d.state.configs), before);
  await d.runtime.dispose();
}

// ===== 6) 未知字段：忽略并提示，其余字段照常导入 =====
{
  const { d } = await makeDomain('unknown');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  b.data.ai.brandNewPreference = 7;
  b.data.ai.bind = { identity: 'talent', accountId: 'evil' }; // 运行态字段：忽略，不能恢复绑定
  b.data.configs['talent::s1'].popup.brandNewFlag = true;
  b.data.configs['talent::s1'].futureGroup = { x: 1 };
  b.data.configs['ghost::unknown'] = { comment: { messages: [{ content: '未知身份不能落盘' }] } };
  b.data.configs['merchant::s2'] = { comment: { messages: [{ content: '另一已知身份也备份' }] } };
  b.data.configs['not-a-scope'] = { popup: {} };
  b.data.completelyUnknown = { hello: 1 };
  const preview = await d.configBackupImport('talent', b, { dryRun: true });
  check('6.1 未知字段不阻断导入', preview.ok, preview.error?.message);
  const ignored = ((preview.value && preview.value.ignored) || []).join(' | ');
  check('6.2 提示未知偏好字段', ignored.includes('data.ai.brandNewPreference'), ignored);
  check('6.3 提示运行态字段已忽略', ignored.includes('data.ai.bind') && ignored.includes('运行态'), ignored);
  check('6.4 提示未知账号字段', ignored.includes('popup.brandNewFlag'), ignored);
  check('6.5 提示未知分组', ignored.includes('futureGroup'), ignored);
  check('6.6 提示未知身份作用域', ignored.includes('ghost::unknown'), ignored);
  check('6.7 提示非法作用域键', ignored.includes('not-a-scope'), ignored);
  check('6.8 提示未知区块', ignored.includes('data.completelyUnknown'), ignored);

  await d.aiSetConfig({ prompt: '旧值', keywordReply: [] });
  await d.saveConfig('talent', 's1', { popup: { loopMode: 'single' } });
  const r = await d.configBackupImport('talent', b);
  check('6.9 真实导入成功', r.ok, r.error?.message);
  eq('6.10 已知字段仍被导入', d.ai.snapshot().prompt, AI_FULL.prompt);
  eq('6.11 未知身份没有被写入', d.state.configs['ghost::unknown'], undefined);
  check('6.11b 已知的另一身份作用域会按全量备份导入', Boolean(d.state.configs['merchant::s2']), Object.keys(d.state.configs));
  check('6.12 运行态 bind 未被恢复', d.ai.snapshot().bind === null, d.ai.snapshot().bind);
  eq('6.13 未知字段没有落盘', d.state.configs['talent::s1'].popup.brandNewFlag, undefined);
  await d.runtime.dispose();
}

// ===== 7) 原子导入：字段级错误 → 一个字段都不写 =====
{
  const { d, dir } = await makeDomain('atomic');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  const bad = JSON.parse(JSON.stringify(b));
  bad.data.ai.prompt = '不该被写入的提示词';
  bad.data.configs['talent::s1'].comment.messages[1].content = 'x'.repeat(60);
  bad.data.configs['talent::s1'].popup.loopMode = 'invalid-mode';
  const beforeState = JSON.stringify(d.state.configs);
  const beforeDisk = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
  const r = await d.configBackupImport('talent', bad);
  check('7.1 有字段级错误就整体拒绝', !r.ok && r.error?.code === 'BACKUP_INVALID', r.error?.message);
  const errText = ((r.error && r.error.errors) || []).join(' | ');
  check('7.2 错误信息带字段路径', errText.includes('data.configs.talent::s1.comment.messages'), errText);
  check('7.3 错误信息指出第几条', errText.includes('第 2 条'), errText);
  check('7.4 错误信息覆盖多个字段', errText.includes('popup.loopMode'), errText);
  eq('7.5 内存配置逐字未变', JSON.stringify(d.state.configs), beforeState);
  eq('7.6 磁盘配置逐字未变', await fs.readFile(path.join(dir, 'state.json'), 'utf8'), beforeDisk);
  eq('7.7 AI 配置也未写入', d.ai.snapshot().prompt, AI_FULL.prompt);
  await d.runtime.dispose();
}

// ===== 8) 复用既有校验：错误文案来自原实现，不是另写一套 =====
{
  const { d } = await makeDomain('reuse');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;

  const badKw = JSON.parse(JSON.stringify(b));
  badKw.data.ai.keywordReply[0].keyword = '   ';
  const r1 = await d.configBackupImport('talent', badKw);
  check('8.1 空关键词被 keywordReply.normalize 拒绝', !r1.ok && String(r1.error?.message).includes('关键词为空'), r1.error?.message);

  const badModel = JSON.parse(JSON.stringify(b));
  badModel.data.ai.model = 'provider::model';
  const r2 = await d.configBackupImport('talent', badModel);
  check('8.2 字符串模型被 normalizeModelSelection 拒绝', !r2.ok && String(r2.error?.message).includes('不接受字符串'), r2.error?.message);

  const badMsg = JSON.parse(JSON.stringify(b));
  badMsg.data.configs['talent::s1'].comment.messages[0].content = 'x'.repeat(51);
  const r3 = await d.configBackupImport('talent', badMsg);
  check('8.3 超长话术被 prepareMessages 拒绝', !r3.ok && String(r3.error?.message).includes('字数超出 50 字'), r3.error?.message);

  const noMsg = JSON.parse(JSON.stringify(b));
  noMsg.data.configs['talent::s1'].comment.messages = [];
  const r4 = await d.configBackupImport('talent', noMsg);
  check('8.4 空话术列表被拒绝', !r4.ok && String(r4.error?.message).includes('至少一条消息'), r4.error?.message);

  // 合法固定话术：导入结果与真实 setConfig 的归一化结果一致（enabled 缺省视为启用）
  const okKw = JSON.parse(JSON.stringify(b));
  okKw.data.ai.keywordReply = [{ keyword: '  到货  ', text: '  到货啦  ' }];
  const r5 = await d.configBackupImport('talent', okKw);
  check('8.5 合法固定话术导入成功', r5.ok, r5.error?.message);
  eq('8.6 归一化结果与 AI 引擎一致', d.ai.snapshot().keywordReply, [{ keyword: '到货', text: '到货啦', enabled: true }]);
  await d.runtime.dispose();
}

// ===== 9) 运行中任务拒绝导入（导出不受影响）=====
{
  const { d } = await makeDomain('running');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  d.tasks.set('talent::s1:comment', { isRunning: () => true });
  const r = await d.configBackupImport('talent', b);
  check('9.1 有运行中任务时拒绝导入', !r.ok && r.error?.code === 'TASK_RUNNING', r.error?.message);
  check('9.2 拒绝文案列出具体任务', r.error?.message.includes('自动发言'), r.error?.message);
  const ex = d.configBackupExport('talent');
  check('9.3 运行中仍可导出', ex.ok && ex.value.schemaVersion === BACKUP_SCHEMA_VERSION);
  d.tasks.clear();
  const r2 = await d.configBackupImport('talent', b);
  check('9.4 停掉任务后可导入', r2.ok, r2.error?.message);
  eq('9.5 导入不删除不在备份内的商品队列', d.state.configs['talent::s1'].popup.goodsItems, [{ id: 101, name: '商品A' }]);
  await d.runtime.dispose();
}

// ===== 10) 空配置：空状态导出、空备份导入都不报错 =====
{
  const { d } = await makeDomain('empty');
  const b = d.configBackupExport(null).value;
  eq('10.1 空状态导出 configs 为空', b.data.configs, {});
  check('10.2 空状态导出不抛错且有 ai 段', Boolean(b.data.ai) && b.schemaVersion === BACKUP_SCHEMA_VERSION);
  const before = JSON.stringify(d.state.configs);
  const emptyBackup = { schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: new Date(0).toISOString(), data: { ai: {}, configs: {} } };
  const r = await d.configBackupImport(null, emptyBackup);
  check('10.3 空备份导入成功', r.ok && r.value.applied === true, r.error?.message);
  eq('10.4 空备份不改变配置', JSON.stringify(d.state.configs), before);
  eq('10.5 空备份预览为 0 项', (await d.configBackupImport(null, emptyBackup, { dryRun: true })).value.totalFields, 0);
  await d.runtime.dispose();
}

// ===== 11) dryRun：只校验与预览，确认前不写盘 =====
{
  const { d, dir } = await makeDomain('preview');
  await seedDomain(d);
  await d.aiSetConfig({ prompt: '旧提示词' });
  const b = d.configBackupExport('talent').value;
  const diskBefore = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
  const cfgBefore = JSON.stringify(d.state.configs);
  const p = await d.configBackupImport('talent', b, { dryRun: true });
  check('11.1 预览成功', p.ok && p.value?.dryRun === true && p.value.applied === false, p.error?.message);
  const scopes = p.value?.scopes;
  check('11.2 预览列出 AI 与账号作用域', scopes.some((s) => s.scope === 'ai') && scopes.some((s) => s.scope === 'talent::s1'), scopes);
  const aiScope = scopes.find((s) => s.scope === 'ai');
  check('11.3 预览含字段数与条数', aiScope.fields > 0 && aiScope.items.some((i) => i.label === '关键词固定话术' && i.count === 1), aiScope);
  eq('11.4 预览不写内存', JSON.stringify(d.state.configs), cfgBefore);
  eq('11.5 预览不写磁盘', await fs.readFile(path.join(dir, 'state.json'), 'utf8'), diskBefore);
  const r = await d.configBackupImport('talent', b);
  eq('11.6 预览与实际应用的计数一致', r.value?.totalFields, p.value?.totalFields);
  await d.runtime.dispose();
}

// ===== 12) HTTP 路由：导出下载数据、预览、确认应用、错误码与字段级错误 =====
function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path: pathname,
      headers: data ? { 'content-type': 'application/json', 'x-miniapp-request': '1', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null; try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
{
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dylt-cfgbak-http-'));
  tmpDirs.push(tmpRoot);
  const app = await start({
    listen: { port: 0, host: '127.0.0.1' }, dataDir: tmpRoot, logger,
    signal: new AbortController().signal, pluginRoot: PLUGIN_ROOT, agent: null,
  });
  const { port, domain } = app;
  await seedDomain(domain);
  const post = (p, body) => request(port, 'POST', p, body);

  const ex = await post('/api/config/export', { identity: 'talent' });
  check('12.1 导出路由 200', ex.status === 200 && ex.body?.ok === true, ex.body);
  eq('12.2 导出信封版本', ex.body?.data?.schemaVersion, BACKUP_SCHEMA_VERSION);
  const backup = ex.body.data;

  const preview = await post('/api/config/import', { identity: 'talent', backup, dryRun: true });
  check('12.3 预览路由 200 且未应用', preview.status === 200 && preview.body?.data?.applied === false, preview.body);
  const cfgBefore = JSON.stringify((await request(port, 'GET', '/api/state')).body?.data?.configs);

  const apply = await post('/api/config/import', { identity: 'talent', backup, dryRun: false });
  check('12.4 确认导入 200 且已应用', apply.status === 200 && apply.body?.data?.applied === true, apply.body);
  const cfgAfter = JSON.stringify((await request(port, 'GET', '/api/state')).body?.data?.configs);
  check('12.5 服务端状态确实变化（提示词被恢复）', cfgAfter.includes(AI_FULL.prompt) && cfgAfter !== cfgBefore, cfgAfter.slice(0, 160));

  const badVersion = { ...backup, schemaVersion: 99 };
  const bv = await post('/api/config/import', { identity: 'talent', backup: badVersion });
  check('12.6 版本不匹配 400 + code', bv.status === 400 && bv.body?.code === 'BACKUP_VERSION_MISMATCH', bv.body);
  check('12.7 版本错误带说明', String(bv.body?.error).includes('99') && String(bv.body?.error).includes(String(BACKUP_SCHEMA_VERSION)), bv.body?.error);

  const badField = JSON.parse(JSON.stringify(backup));
  badField.data.ai.keywordReply[0].keyword = '';
  const bf = await post('/api/config/import', { identity: 'talent', backup: badField });
  check('12.8 字段级错误回传给界面', bf.status === 400 && Array.isArray(bf.body?.errors) && bf.body.errors.some((e) => e.includes('关键词为空')), bf.body);

  const notObject = await post('/api/config/import', { identity: 'talent', backup: 'not-an-object' });
  check('12.9 非对象备份 400', notObject.status === 400 && notObject.body?.code === 'BACKUP_INVALID', notObject.body);

  await app.dispose();
}

// ===== 13) 页面接线：导出下载；选文件后先预览，确认后才应用 =====
{
  const source = clientSource();
  const html = await fs.readFile(path.join(ROOT, 'miniapp/client/index.html'), 'utf8');
  for (const id of ['btn-cfg-export', 'cfg-import-file', 'cfg-import-preview', 'btn-cfg-import-apply', 'cfg-status', 'cfg-error']) {
    check('13.1 存在设置区控件 #' + id, html.includes('id="' + id + '"'));
  }
  check('13.2 确认按钮默认禁用', /id="btn-cfg-import-apply"[^>]*disabled/.test(html));
  check('13.3 页面说明不含登录态', /不含 cookie、登录态、令牌、账号凭据/.test(html));

  const calls = [];
  const el = (id) => {
    const e = {
      id, value: '', checked: false, textContent: '', innerHTML: '', hidden: false, disabled: false,
      title: '', scrollTop: 0, scrollHeight: 0, children: [], options: [], dataset: {}, style: {},
      files: null, href: '', download: '', onclick: null, listeners: {},
      setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
      addEventListener(t, fn) { (e.listeners[t] ||= []).push(fn); },
      removeEventListener() {},
      appendChild(c) { e.children.push(c); if (c && c.tagName === 'option') e.options.push(c); return c; },
      removeChild(c) { const i = e.children.indexOf(c); if (i >= 0) e.children.splice(i, 1); return c; },
      querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
      focus() {}, remove() {}, click() { e.clicked = true; },
      get firstChild() { return e.children[0] || null; },
    };
    return e;
  };
  const els = new Map();
  const getEl = (id) => { if (!els.has(id)) els.set(id, el(id)); return els.get(id); };
  const fakeBackup = {
    schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: new Date(0).toISOString(),
    data: { ai: { prompt: '来自备份' }, configs: {} },
  };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Date, JSON, Math, Number,
    String, Array, Object, Promise, RegExp, Error, Boolean, Buffer,
    URL: { createObjectURL: (blob) => { sandbox.lastBlob = blob; return 'blob:stub'; }, revokeObjectURL() {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    document: {
      getElementById: getEl,
      body: getEl('body'),
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag) => { const x = el(tag); x.tagName = tag; return x; },
      createTextNode: (t) => ({ textContent: String(t) }),
      addEventListener() {},
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    fetch: async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
      calls.push({ url, body });
      let data;
      if (url === '/api/config/export') data = { ok: true, data: fakeBackup };
      else if (url === '/api/config/import') data = { ok: true, data: { totalFields: 1, scopes: [{ scope: 'ai', label: 'AI 自动回复', fields: 1, items: [] }], ignored: [], applied: body.dryRun !== true } };
      else data = { ok: true, data: { configs: {}, ai: {} } };
      return { ok: true, status: 200, text: async () => JSON.stringify(data) };
    },
    EventSource: class { constructor() {} close() {} addEventListener() {} },
    confirm: () => true,
    scrollTo() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  let loaded = true;
  try { vm.runInContext(source, sandbox, { filename: 'app.js' }); }
  catch (e) { loaded = false; check('13.4 客户端源码可加载', false, String(e?.message || e)); }
  check('13.4 客户端源码可加载', loaded);
  if (loaded) {
    await getEl('btn-cfg-export').onclick();
    check('13.5 导出触发真实请求', calls.some((c) => c.url === '/api/config/export'), calls.map((c) => c.url));
    const anchors = getEl('body').children.filter((x) => x.tagName === 'a');
    check('13.6 导出触发下载', anchors.length === 1 && anchors[0].clicked === true, anchors.length);
    check('13.7 下载文件名带 JSON 后缀', /^douyin-live-config-\d{8}-\d{6}\.json$/.test(anchors[0]?.download || ''), anchors[0]?.download);
    check('13.8 下载内容就是服务端信封', sandbox.lastBlob && JSON.parse(sandbox.lastBlob.parts[0]).schemaVersion === BACKUP_SCHEMA_VERSION);

    const fileEl = getEl('cfg-import-file');
    fileEl.value = 'C:\\fake\\backup.json'; // 先填非空值，验证 change 后立即清空（支持同路径重选）
    fileEl.files = [{ text: async () => JSON.stringify(fakeBackup) }];
    for (const fn of (fileEl.listeners.change || [])) await fn();
    check('13.9a 选文件后立即清空 value（支持同路径重选）', fileEl.value === '', fileEl.value);
    const importCalls = calls.filter((c) => c.url === '/api/config/import');
    check('13.9 选文件后先发 dryRun 预览', importCalls.length === 1 && importCalls[0].body.dryRun === true, importCalls.map((c) => c.body?.dryRun));
    check('13.10 预览展示将覆盖的内容', getEl('cfg-import-preview').children.some((c) => String(c.textContent).includes('将覆盖')), getEl('cfg-import-preview').children.map((c) => c.textContent));
    check('13.11 预览后确认按钮可用', getEl('btn-cfg-import-apply').disabled === false);

    await getEl('btn-cfg-import-apply').onclick();
    const after = calls.filter((c) => c.url === '/api/config/import');
    check('13.12 确认后才应用', after.length === 2 && after[1].body.dryRun === false, after.map((c) => c.body?.dryRun));
    check('13.13 应用后确认按钮复位', getEl('btn-cfg-import-apply').disabled === true);

    // 校验失败路径：先填 value → 令 dryRun 返回失败 → 触发 change → 断言 value 已清空且确认按钮禁用
    const realFetch = sandbox.fetch;
    sandbox.fetch = async () => ({ ok: true, status: 400, text: async () => JSON.stringify({ ok: false, error: '备份校验未通过' }) });
    try {
      fileEl.value = 'C:\\fake\\bad-backup.json';
      fileEl.files = [{ text: async () => '{"schemaVersion":99}' }];
      for (const fn of (fileEl.listeners.change || [])) await fn();
      check('13.14 校验失败后 value 仍已清空（支持同路径重选）', fileEl.value === '', fileEl.value);
      check('13.15 校验失败后确认按钮保持禁用', getEl('btn-cfg-import-apply').disabled === true);
    } finally {
      sandbox.fetch = realFetch;
    }
  }
}

// ===== 14) 导入失败原子回滚：ai.config 与 ai.limiter 都恢复为导入前实例 =====
{
  const { d } = await makeDomain('rollback-limiter');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  // 先把配置改坏（perMinute 变化会重建 limiter），记录导入前状态
  await d.aiSetConfig({ prompt: '坏提示词', perMinute: 15 });
  const aiBefore = { ...d.ai.config };
  const limiterBefore = d.ai.limiter;
  const realPersistAi = d.persistAi.bind(d);
  d.persistAi = async () => { throw new Error('磁盘写入失败'); };
  const r = await d.configBackupImport('talent', b);
  check('14.1 写盘抛错 → BACKUP_APPLY_FAILED', !r.ok && r.error?.code === 'BACKUP_APPLY_FAILED', r.error?.message);
  check('14.2 ai.config 完整回滚', JSON.stringify(d.ai.config) === JSON.stringify(aiBefore), d.ai.config);
  check('14.3 ai.limiter 恢复为导入前实例', d.ai.limiter === limiterBefore, { before: limiterBefore, after: d.ai.limiter });
  d.persistAi = realPersistAi;
  await d.runtime.dispose();
}

// ===== 15) 开播探测守卫：正在探测时拒绝导入；未在探测的残留 watcher 不误拒 =====
{
  const { d } = await makeDomain('live-guard');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  const key = d.liveKeyOf('talent', 's1');
  d.liveWatchers.set(key, { stateOf: (k) => ({ watching: k === key }) });
  const r = await d.configBackupImport('talent', b);
  check('15.1 探测中导入被拒（TASK_RUNNING）', !r.ok && r.error?.code === 'TASK_RUNNING', r.error?.message);
  check('15.2 提示含「开播探测」', String(r.error?.message).includes('开播探测'), r.error?.message);
  d.liveWatchers.set(key, { stateOf: () => ({ watching: false }) });
  const r2 = await d.configBackupImport('talent', b);
  check('15.3 未在探测的残留 watcher 不误拒', r2.ok === true, r2.error?.message);
  await d.runtime.dispose();
}

// ===== 16) displayMs 下限收紧到 300：0/299 被拒，300 通过 =====
{
  const { d } = await makeDomain('display-min');
  await seedDomain(d);
  const b = d.configBackupExport('talent').value;
  const bad = JSON.parse(JSON.stringify(b));
  bad.data.configs['talent::s1'].popup.displayMs = 0;
  const r0 = await d.configBackupImport('talent', bad);
  check('16.1 displayMs:0 → BACKUP_INVALID', !r0.ok && r0.error?.code === 'BACKUP_INVALID', r0.error?.message);
  check('16.2 提示给出 300–3600000 范围', /300/.test(String(r0.error?.message)) && /3600000/.test(String(r0.error?.message)), r0.error?.message);
  bad.data.configs['talent::s1'].popup.displayMs = 299;
  const r299 = await d.configBackupImport('talent', bad);
  check('16.3 displayMs:299 → BACKUP_INVALID', !r299.ok && r299.error?.code === 'BACKUP_INVALID', r299.error?.message);
  bad.data.configs['talent::s1'].popup.displayMs = 300;
  const r300 = await d.configBackupImport('talent', bad);
  check('16.4 displayMs:300 通过', r300.ok === true, r300.error?.message);
  await d.runtime.dispose();
}

for (const dir of tmpDirs) { try { await fs.rm(dir, { recursive: true, force: true }); } catch {} }

console.log('SUMMARY ' + pass + ' passed, ' + fails.length + ' failed');
for (const f of fails) console.log('  FAIL ' + f);
process.exit(fails.length ? 1 : 0);
