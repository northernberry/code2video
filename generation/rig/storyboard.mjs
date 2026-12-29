// Layer 1 (Director Storyboard, Art Direction, Staging & Identity) interface aligned with:
// - Generation Spec §1, §1.1 ("分镜定身份，编码定几何"), §2, §6
// - Verification Spec §8.2 (inline @id / @id.part mentions, compatible with scanBindings)
// Strictly separates pure semantic events, art direction & staging from Layer 2 relation declarations (no motion tracks, no coordinates).
// Layer 1 -> Layer 2 event coverage & graph checks are strictly L1->L2 consistency diagnostics (NEVER verifier assertions).

import Ajv from 'ajv';
import { readFileSync } from 'node:fs';
import { digest } from '../../src/contracts.mjs';
import { publicAuthorBrief } from '../../src/author.mjs';
import { deliveryContract } from '../../src/media.mjs';
import { isReferenceId } from '../plan.mjs';
import { mentions } from '../../scripts/relation-probe/binding/protocol.mjs';
import { summarizeRigForWriter } from './audit.mjs';
import { compileRig } from './compile.mjs';
import { expectedAudioAnchorEvents } from './audio.mjs';
import { DEFAULT_ENGINE, SUPPORTED_ENGINES, getEngineAdapter, resolveEngine } from './engines/index.mjs';

const text = { type: 'string', pattern: '\\S' };
const id = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$' };
const frame = { type: 'integer', minimum: 0 };
const list = (items, minItems = 0) => ({ type: 'array', items, minItems });
const idList = (min = 0) => ({ ...list(id, min), uniqueItems: true });
const references = (min = 0) => ({ ...list({ type: 'string', minLength: 1 }, min), uniqueItems: true });
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const TIME_EXPR_RE = /^([A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})?)(?:\+(\d+))?$/;
// Scrub explicit standard email addresses (letter-initial local part + common lowercase TLD) before detecting
// ASCII/fullwidth @id mentions across all beats[].staging fields.
// Catches @lamp, fullwidth ＠lamp, 2@lamp, foo_@lamp, 2@T.mouth, foo_@T.mouth while sparing hello@example.com and @2x.
const EMAIL_RE = /(?<![A-Za-z0-9_])[A-Za-z](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|edu|gov|io|ai|co|dev|app|cn|uk|de|jp|me|xyz|example)(?![A-Za-z0-9_-])/g;
const STAGING_MENTION_RE = /[@＠][A-Za-z][A-Za-z0-9_.-]*/g;

function findStagingMentions(value) {
  if (typeof value !== 'string') return [];
  const scrubbed = value.replace(EMAIL_RE, ' ');
  return [...scrubbed.matchAll(STAGING_MENTION_RE)].map(m => m[0].replace(/\.+$/, ''));
}

function storyboardError(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

function isEntityOrPartId(value) {
  if (typeof value !== 'string') return false;
  const pieces = value.split('.');
  return (pieces.length === 1 || pieces.length === 2) && pieces.every(isReferenceId);
}

function ownerOf(key) {
  const dot = key.indexOf('.');
  return dot > 0 ? key.slice(0, dot) : key;
}

const beatEventForm = object({
  id,
  participants: references(1),
  after: {
    oneOf: [
      { type: 'string', minLength: 1 },
      references(0),
    ],
  },
  source: references(1),
  summary: text,
}, ['id', 'participants', 'source', 'summary']);

const paletteForm = object({
  ground: text,
  primary: text,
  secondary: text,
  moodProgression: text,
});

const visualGrammarForm = object({
  medium: text,
  lineAndFinish: text,
  figureScale: text,
});

const lookSheetItemForm = object({
  target: text,
  visualCues: text,
  proportion: text,
}, ['target', 'visualCues']);

const stagingEnvironmentForm = object({
  background: text,
  midground: text,
  lighting: text,
});

const audioCueForm = object({
  id,
  event: id,
  beat: id,
  kind: text,
  description: text,
  asset: text,
}, ['id', 'kind', 'description']);

const audioBgmForm = object({
  style: text,
  asset: text,
  duckOnSpeech: { type: 'boolean' },
}, ['style']);

const storyboardAudioForm = object({
  mood: text,
  bgm: audioBgmForm,
  cues: list(audioCueForm, 0),
}, ['mood', 'cues']);

const narrationId = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,53}$' };

const beatNarrationForm = object({
  id: narrationId,
  text,
  language: text,
  speaker: text,
  voice: text,
  asset: text,
  padBeforeFrames: frame,
  padAfterFrames: { type: 'integer', minimum: 1 },
}, ['id', 'text']);

const beatStagingForm = object({
  framing: text,
  camera: text,
  environment: stagingEnvironmentForm,
  blocking: text,
  transition: text,
});

function makeStoryboardForm(strict = false) {
  return object({
    briefHash: text,
    engine: { type: 'string', enum: [...SUPPORTED_ENGINES] },
    analysis: object({
      known: list(object({
        id,
        quote: text,
        scope: { type: 'string', enum: ['global', 'beat'] },
      }, ['id', 'quote']), 1),
      assets: list(object({ path: text, use: text })),
      missing: list(text),
      choices: list(object({ id, question: text, decision: text, why: text })),
    }),
    viewer: object({ audience: text, assumption: text, intent: text }),
    style: object({
      principle: text,
      avoid: text,
      accent: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
      techniques: list(object({ id, method: text, effect: text }), 1),
      palette: paletteForm,
      visualGrammar: visualGrammarForm,
      lookSheet: list(lookSheetItemForm, 1),
    }, strict
      ? ['principle', 'avoid', 'accent', 'techniques', 'palette', 'visualGrammar', 'lookSheet']
      : ['principle', 'avoid', 'accent', 'techniques']),
    concept: text,
    arc: text,
    audio: storyboardAudioForm,
    beats: list(object({
      id,
      start: frame,
      end: frame,
      before: text,
      focus: text,
      cue: text,
      after: text,
      action: text,
      copy: { type: 'string' },
      present: idList(1),
      techniques: references(1),
      known: references(0),
      choices: references(0),
      rules: references(0),
      events: list(beatEventForm, 0),
      staging: beatStagingForm,
      narration: beatNarrationForm,
    }, strict
      ? ['id', 'start', 'end', 'before', 'focus', 'cue', 'after', 'action', 'copy', 'present', 'techniques', 'staging']
      : ['id', 'start', 'end', 'before', 'focus', 'cue', 'after', 'action', 'copy', 'present', 'techniques']), 1),
  }, strict
    ? ['briefHash', 'analysis', 'viewer', 'style', 'concept', 'arc', 'beats']
    : ['briefHash', 'analysis', 'viewer', 'style', 'concept', 'beats']);
}

export const storyboardForm = makeStoryboardForm(false);
export const directorStoryboardForm = makeStoryboardForm(true);

const validate = new Ajv({ allErrors: false }).compile(storyboardForm);

export function storyboardRequest(brief, options = {}) {
  const opts = options ?? {};
  const requireDirectorStaging = opts.requireDirectorStaging ?? true;
  const input = publicAuthorBrief(brief);
  const d = deliveryContract(input);
  const requireAudio = opts.requireAudio ?? Boolean(d.audio_required);
  if (typeof input.brief !== 'string' || !input.brief.trim() || !d.frame_count || !Number.isInteger(d.fps) ||
      d.frame_count / d.fps < d.duration_s[0] || d.frame_count / d.fps > d.duration_s[1]) {
    throw storyboardError('C2V_STORYBOARD_INPUT', 'Need original brief and consistent fixed frames');
  }
  if (input.requirements !== undefined) {
    if (!Array.isArray(input.requirements) ||
        input.requirements.some(r => !r || typeof r !== 'object' || typeof r.id !== 'string' || !isReferenceId(r.id))) {
      throw storyboardError('C2V_STORYBOARD_INPUT', 'Invalid requirements');
    }
    const reqIds = input.requirements.map(r => r.id);
    if (new Set(reqIds).size !== reqIds.length) {
      throw storyboardError('C2V_STORYBOARD_INPUT', 'Duplicate requirement IDs');
    }
  }
  const briefHash = digest(JSON.stringify(input));
  const fieldGuide = {
    engine: '自主选择渲染引擎："three"（三维机械剖切、真实空间深度/多视角三维几何演示）或 "svg"（二维图表、算法状态机、数学推导、平面数据故事与二维角色动画）；严禁依赖外部提示，严格根据原题空间本质自主决定。',
    known: 'analysis.known 的原文条目 ID；scope !== "global" 的每条原句至少被一段引用；scope: "global" 仅用于全局性约束并单列复核。',
    rules: '只引用任务方 requirements 的 ID，不能新增；当 requirements 非空时每条规则至少被一段引用，为空时每段 rules 必须留空。本次任务方规则 ID：' +
      JSON.stringify((input.requirements ?? []).map(r => r.id)) + '。',
    choices: '本段采用的 analysis.choices ID，每条创作选择至少被一段引用。',
    techniques: '本段采用的 style.techniques ID，每段至少引用一项，每项手法至少被一段引用；每拍引用的 { id, method } 会同步投影给 L2 落实节奏与物理手法，完整列表流向 L3。',
    events: '可选的极简纯语义事件列表 { id, participants, after?, source, summary }（不设 kind、不设条数上限），仅用于 L1->L2 一致性诊断与定位线索，非验证端断言。',
    'style.palette': '可选（新导演模式默认必填）全局色板 { ground, primary, secondary, moodProgression }；严禁重复填 accent（已有 style.accent）；题面已指定的色彩要求须如实体现并对应 analysis.known；仅流向 L3 绘制层。',
    'style.visualGrammar': '可选（新导演模式默认必填）视觉语法 { medium, lineAndFinish, figureScale }；medium/lineAndFinish 仅流向 L3，figureScale 定义相对建立镜头的全片统一世界尺度基准，投影给 L2 指导 rest.w/h。',
    'style.lookSheet': '可选（新导演模式默认必填，非空）造型表 [{ target, visualCues, proportion? }]；target 不可重复且须属于本分镜已声明的身份（实体或 entity.part）；完整造型流向 L3，proportion 投影给 L2 作为比例参考。',
    arc: '可选（新导演模式默认必填）顶层全片节奏、光影与情绪演进弧线；仅流向 L3。',
    'beats[].staging': '可选（全有或全无；新导演模式默认必填）每拍镜头与场面调度 { framing, camera, environment: { background, midground, lighting }, blocking, transition }；staging 全部字段严禁出现 @id（仅 beats[].action 允许 @id）；environment 仅流向 L3 且不得用普通名词重复描写本拍 present 中已声明的实体；transition 说明本拍如何切入（承接上一拍）与/或切出（衔接下一拍），首拍写开场切入、末拍写收尾或循环衔接。',
    audio: '可选（当 requireAudio 为真时必填）纯语义声音设计 { mood, bgm?: { style, asset?, duckOnSpeech? }, cues: [{ id, event?, beat?, kind, description, asset? }] }；不写帧号与分贝数值，event 须引用已声明的 beats[].events[].id，beat 须引用已声明的 beats[].id，严禁出现 @id。',
    'beats[].narration': '可选单人旁白 { id (≤54字符), text, language?, speaker?, voice?, asset?, padBeforeFrames?, padAfterFrames? (>=1) }；不写帧号，由资产层实测真实语音时长并按固定拍窗校验。',
  };
  const instructions = readFileSync(new URL('./director-prompt.md', import.meta.url), 'utf8');
  return {
    input,
    briefHash,
    form: requireDirectorStaging ? directorStoryboardForm : storyboardForm,
    fieldGuide,
    instructions,
    requireDirectorStaging: Boolean(requireDirectorStaging),
    requireAudio: Boolean(requireAudio),
  };
}

export function extractStoryboardIdentities(storyboard) {
  const { result, unparsed } = mentions(storyboard.beats);
  const entitySet = new Set();
  const partSet = new Set();
  const keySet = new Set();
  for (const b of storyboard.beats) {
    for (const eid of b.present ?? []) {
      entitySet.add(eid);
      keySet.add(eid);
    }
  }
  for (const m of result) {
    keySet.add(m.key);
    if (m.key.includes('.')) {
      partSet.add(m.key);
      entitySet.add(m.key.split('.')[0]);
    } else {
      entitySet.add(m.key);
    }
  }
  const presenceByBeat = storyboard.beats.map(b => ({
    beat: b.id,
    start: b.start,
    end: b.end,
    present: [...b.present],
  }));
  return {
    entities: [...entitySet],
    parts: [...partSet],
    keys: [...keySet],
    mentions: result,
    unparsed,
    presenceByBeat,
  };
}

function normalizeBeatEvents(storyboard) {
  const events = [];
  for (const b of storyboard.beats ?? []) {
    for (const ev of b.events ?? []) {
      const after = ev.after === undefined
        ? []
        : (Array.isArray(ev.after) ? [...ev.after] : [ev.after]);
      events.push({
        id: ev.id,
        beat: b.id,
        start: b.start,
        end: b.end,
        participants: [...ev.participants],
        after,
        source: [...ev.source],
        summary: ev.summary,
      });
    }
  }
  return events;
}

export function checkStoryboard(brief, storyboard, options = {}) {
  const opts = options ?? {};
  const requireDirectorStaging = opts.requireDirectorStaging ?? false;
  const requireAudio = opts.requireAudio ?? false;
  const req = storyboardRequest(brief);
  if (Array.isArray(storyboard?.missing) && storyboard.missing.length && storyboard.missing.every(s => typeof s === 'string' && s.trim())) {
    throw storyboardError('C2V_STORYBOARD_MISSING', 'Unresolved input: ' + storyboard.missing.join('; '), { missing: storyboard.missing });
  }
  if (!validate(storyboard)) {
    const err0 = validate.errors[0];
    throw storyboardError('C2V_STORYBOARD_SCHEMA', `Invalid storyboard at ${err0.instancePath}: ${err0.message}`, { error: err0 });
  }
  if (req.briefHash !== storyboard.briefHash) {
    throw storyboardError('C2V_STORYBOARD_HASH', 'Brief changed; replan');
  }
  const { analysis, style, beats } = storyboard;
  if (analysis.missing.length) {
    throw storyboardError('C2V_STORYBOARD_MISSING', 'Unresolved input: ' + analysis.missing.join('; '), { missing: analysis.missing });
  }

  // Exact substring provenance check for quoted requirements
  for (const item of analysis.known) {
    if (!brief.brief.includes(item.quote)) {
      throw storyboardError('C2V_STORYBOARD_QUOTE',
        `Unquoted requirement: ${item.id} (quote is not an exact character-for-character substring of input.brief)`,
        { id: item.id, quote: item.quote });
    }
  }

  // Asset inventory check
  const assets = (brief.assets ?? []).map(a => a.path);
  const usedAssets = new Set(analysis.assets.map(a => a.path));
  if (usedAssets.size !== analysis.assets.length || assets.length !== usedAssets.size || assets.some(a => !usedAssets.has(a))) {
    throw storyboardError('C2V_STORYBOARD_ASSETS', 'Asset inventory mismatch');
  }

  // Unique declaration IDs
  for (const [label, arr] of [['known', analysis.known], ['choices', analysis.choices], ['techniques', style.techniques]]) {
    const seen = new Set();
    for (const item of arr) {
      if (seen.has(item.id)) throw storyboardError('C2V_STORYBOARD_DUP', `Duplicate declaration ID in ${label}: ${item.id}`);
      seen.add(item.id);
    }
  }

  // Contiguous [0, frames) beat timeline
  const frames = brief.delivery.frame_count;
  if (beats.at(-1).end !== frames || new Set(beats.map(b => b.id)).size !== beats.length ||
      beats.some((b, i) => b.start !== (i ? beats[i - 1].end : 0) || b.start >= b.end)) {
    throw storyboardError('C2V_STORYBOARD_TIMELINE', `Invalid beat timeline (expected contiguous [0, ${frames}))`);
  }

  // Reference check aligned with generation/plan.mjs:
  // - known: undeclared/invalid rejected; unused rejected ONLY for scope !== 'global' (global known listed for review)
  // - choices: undeclared/invalid/unused rejected
  // - rules: undeclared/invalid/unused rejected (when brief.requirements is empty, beats[].rules must be empty)
  // - techniques: undeclared/invalid/unused rejected
  const knownIds = new Set(analysis.known.map(x => x.id));
  const beatKnownIds = new Set(analysis.known.filter(x => x.scope !== 'global').map(x => x.id));
  const choiceIds = new Set(analysis.choices.map(x => x.id));
  const ruleItems = brief.requirements ?? [];
  const ruleIds = new Set(ruleItems.map(x => x.id));
  const techIds = new Set(style.techniques.map(x => x.id));

  const refSpecs = [
    ['known', knownIds, beatKnownIds],
    ['choices', choiceIds, choiceIds],
    ['rules', ruleIds, ruleIds],
    ['techniques', techIds, techIds],
  ];
  const problems = [];
  for (const [field, validIds, requiredIds] of refSpecs) {
    const found = new Set(beats.flatMap(b => b[field] ?? []));
    for (const refId of [...found].sort()) {
      if (!validIds.has(refId)) {
        problems.push({ field, kind: isReferenceId(refId) ? 'undeclared' : 'invalid', id: refId });
      }
    }
    for (const reqId of [...requiredIds].sort()) {
      if (!found.has(reqId)) {
        problems.push({ field, kind: 'unused', id: reqId });
      }
    }
  }
  if (problems.length) {
    const counts = {};
    for (const p of problems) {
      const k = `${p.field}.${p.kind}`;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    const examples = problems.slice(0, 4).map(p => `${p.field}.${p.kind} ${JSON.stringify(p.id.length > 72 ? p.id.slice(0, 69) + '...' : p.id)}`);
    const err = storyboardError(
      'C2V_STORYBOARD_REF',
      `${problems.length} reference issue(s) ${JSON.stringify(counts)}; ${examples.join('; ')}${problems.length > 4 ? '; ...' : ''}`,
      { problems, counts }
    );
    err.problems = problems;
    throw err;
  }

  // Inline @id / @id.part mentions & staging presence consistency
  const identities = extractStoryboardIdentities(storyboard);
  if (identities.unparsed.length) {
    throw storyboardError('C2V_STORYBOARD_MENTION',
      `Malformed @mention(s): ${identities.unparsed.map(u => `${u.beat}:${u.token}`).join(', ')}`,
      { unparsed: identities.unparsed });
  }
  const presentMap = new Map(beats.map(b => [b.id, new Set(b.present)]));
  for (const m of identities.mentions) {
    const owner = m.key.split('.')[0];
    if (!presentMap.get(m.beat).has(owner)) {
      throw storyboardError('C2V_STORYBOARD_PRESENCE',
        `Beat ${m.beat} mentions @${m.key} in action but "${owner}" is missing from beat.present`,
        { beat: m.beat, key: m.key, owner });
    }
  }
  for (const b of beats) {
    for (const eid of b.present) {
      if (!isReferenceId(eid) || eid.includes('.')) {
        throw storyboardError('C2V_STORYBOARD_PRESENCE', `Invalid top-level entity ID "${eid}" in beat ${b.id}.present`);
      }
    }
  }

  // Mechanical-only hard checks for optional beats[].events:
  // 1. Unique event ID across all beats
  // 2. Known source IDs (known | choices | rules)
  // 3. Known participant IDs (declared in storyboard identities) & owner present in beat.present
  // 4. Known after event IDs & acyclic after dependency graph
  const normalizedEvents = normalizeBeatEvents(storyboard);
  const declaredIdentities = new Set(identities.keys);
  const validSourceIds = new Set([...knownIds, ...choiceIds, ...ruleIds]);
  const eventById = new Map();

  for (const ev of normalizedEvents) {
    if (eventById.has(ev.id)) {
      throw storyboardError('C2V_STORYBOARD_DUP', `Duplicate event ID across storyboard beats: ${ev.id}`,
        { kind: 'event', id: ev.id, beat: ev.beat });
    }
    eventById.set(ev.id, ev);
  }

  for (const ev of normalizedEvents) {
    for (const srcId of ev.source) {
      if (!validSourceIds.has(srcId)) {
        throw storyboardError('C2V_STORYBOARD_EVENT',
          `Event ${ev.id} in beat ${ev.beat} references unknown source ID "${srcId}"`,
          { kind: 'unknown_source', beat: ev.beat, event: ev.id, sourceId: srcId });
      }
    }
    const beatPresent = presentMap.get(ev.beat);
    for (const p of ev.participants) {
      if (!isEntityOrPartId(p) || !declaredIdentities.has(p)) {
        throw storyboardError('C2V_STORYBOARD_EVENT',
          `Event ${ev.id} in beat ${ev.beat} references unknown participant ID "${p}"`,
          { kind: 'unknown_participant', beat: ev.beat, event: ev.id, participant: p });
      }
      const owner = ownerOf(p);
      if (!beatPresent.has(owner)) {
        throw storyboardError('C2V_STORYBOARD_PRESENCE',
          `Event ${ev.id} in beat ${ev.beat} lists participant "${p}" whose owner "${owner}" is missing from beat.present`,
          { kind: 'offstage_participant', beat: ev.beat, event: ev.id, participant: p, owner });
      }
    }
    for (const prereq of ev.after) {
      if (!eventById.has(prereq)) {
        throw storyboardError('C2V_STORYBOARD_EVENT',
          `Event ${ev.id} in beat ${ev.beat} references unknown after event ID "${prereq}"`,
          { kind: 'unknown_after', beat: ev.beat, event: ev.id, afterId: prereq });
      }
    }
  }

  // Acyclic check on event.after edges
  const visited = new Set();
  const visiting = new Set();
  function checkAfterCycle(eid, stack) {
    if (visited.has(eid)) return;
    if (visiting.has(eid)) {
      const idx = stack.indexOf(eid);
      const cycle = [...stack.slice(Math.max(0, idx)), eid];
      throw storyboardError('C2V_STORYBOARD_CYCLE', `Cycle in storyboard event.after dependencies: ${cycle.join(' -> ')}`, { cycle });
    }
    visiting.add(eid);
    for (const dep of eventById.get(eid).after) {
      checkAfterCycle(dep, [...stack, eid]);
    }
    visiting.delete(eid);
    visited.add(eid);
  }
  for (const eid of eventById.keys()) checkAfterCycle(eid, []);

  // Director art direction & staging mechanical checks:
  // 1. style.lookSheet targets must be unique and belong to declared storyboard identities (entity or entity.part).
  if (style.lookSheet !== undefined) {
    const seenLookTargets = new Set();
    for (const entry of style.lookSheet) {
      if (seenLookTargets.has(entry.target)) {
        throw storyboardError('C2V_STORYBOARD_LOOKSHEET',
          `Duplicate style.lookSheet target "${entry.target}"`,
          { kind: 'duplicate_target', target: entry.target });
      }
      if (!isEntityOrPartId(entry.target) || !declaredIdentities.has(entry.target)) {
        throw storyboardError('C2V_STORYBOARD_LOOKSHEET',
          `style.lookSheet target "${entry.target}" is not a declared storyboard identity`,
          { kind: 'undeclared_target', target: entry.target });
      }
      seenLookTargets.add(entry.target);
    }
  }

  // 2. All-or-nothing beats[].staging consistency.
  const beatsWithStaging = beats.filter(b => b.staging !== undefined);
  const beatsWithoutStaging = beats.filter(b => b.staging === undefined);
  if (beatsWithStaging.length > 0 && beatsWithoutStaging.length > 0) {
    const missingBeats = beatsWithoutStaging.map(b => b.id);
    throw storyboardError('C2V_STORYBOARD_STAGING_INCOMPLETE',
      `Incomplete beat staging: missing staging on beat(s) ${missingBeats.join(', ')}`,
      { missingBeats, presentBeats: beatsWithStaging.map(b => b.id) });
  }

  // 3. Staging identity-mention firewall: ALL beats[].staging fields must not contain @id / ＠id mentions.
  //    @id mentions are exclusively allowed in beats[].action.
  const stagingMentions = [];
  for (const b of beats) {
    if (!b.staging) continue;
    const stagingFields = [
      ['framing', b.staging.framing],
      ['camera', b.staging.camera],
      ['blocking', b.staging.blocking],
      ['transition', b.staging.transition],
      ['environment.background', b.staging.environment?.background],
      ['environment.midground', b.staging.environment?.midground],
      ['environment.lighting', b.staging.environment?.lighting],
    ];
    for (const [field, val] of stagingFields) {
      for (const token of findStagingMentions(val)) {
        stagingMentions.push({ beat: b.id, field, token });
      }
    }
  }
  if (stagingMentions.length) {
    const first = stagingMentions[0];
    const summary = stagingMentions.map(x => `${x.beat}.staging.${x.field}:${x.token}`).join(', ');
    throw storyboardError('C2V_STORYBOARD_STAGING_MENTION',
      `beats[].staging must not contain @id identity mentions (${summary}); @id mentions are only allowed in beats[].action`,
      { beat: first.beat, field: first.field, token: first.token, mentions: stagingMentions });
  }

  // 4. Optional strict director staging mode (default false for 100% backward compatibility with frozen historical storyboards).
  if (requireDirectorStaging === true) {
    const missing = [];
    if (!style.palette) missing.push('style.palette');
    if (!style.visualGrammar) missing.push('style.visualGrammar');
    if (!Array.isArray(style.lookSheet) || style.lookSheet.length === 0) missing.push('style.lookSheet');
    if (typeof storyboard.arc !== 'string' || !storyboard.arc.trim()) missing.push('arc');
    const missingStagingBeats = beatsWithoutStaging.map(b => b.id);
    if (missingStagingBeats.length) missing.push('beats[].staging');
    if (missing.length) {
      const desc = missing.map(f =>
        f === 'beats[].staging' ? `beats[].staging (${missingStagingBeats.join(', ')})` : f
      );
      throw storyboardError('C2V_STORYBOARD_DIRECTOR_INCOMPLETE',
        `Strict director staging mode missing required field(s): ${desc.join(', ')}`,
        { missing, missingStagingBeats });
    }
  }

  // 5. Optional pure-semantic audio block & per-beat narration mechanical checks
  const beatIdSet = new Set(beats.map(b => b.id));
  const hasAudioBlock = storyboard.audio !== undefined;
  const narrationBeats = beats.filter(b => b.narration !== undefined);
  if (requireAudio === true && !hasAudioBlock && narrationBeats.length === 0) {
    throw storyboardError('C2V_STORYBOARD_AUDIO_REQUIRED',
      'Audio is required for this request: provide top-level audio block or at least one beat narration');
  }
  const seenNarrationIds = new Set();
  for (const b of narrationBeats) {
    const nar = b.narration;
    if (seenNarrationIds.has(nar.id)) {
      throw storyboardError('C2V_STORYBOARD_AUDIO_REF', `Duplicate narration id "${nar.id}"`, { id: nar.id, beat: b.id });
    }
    seenNarrationIds.add(nar.id);
    if (nar.asset !== undefined && !usedAssets.has(nar.asset)) {
      throw storyboardError('C2V_STORYBOARD_AUDIO_REF',
        `Narration "${nar.id}" references undeclared asset "${nar.asset}"`,
        { id: nar.id, asset: nar.asset });
    }
    for (const token of findStagingMentions(nar.text)) {
      throw storyboardError('C2V_STORYBOARD_STAGING_MENTION',
        `beats[${b.id}].narration.text must not contain @id mention (${token})`,
        { beat: b.id, field: 'narration.text', token });
    }
  }
  if (hasAudioBlock) {
    const aud = storyboard.audio;
    for (const token of findStagingMentions(aud.mood)) {
      throw storyboardError('C2V_STORYBOARD_STAGING_MENTION',
        `audio.mood must not contain @id mention (${token})`,
        { field: 'audio.mood', token });
    }
    if (aud.bgm) {
      if (aud.bgm.asset !== undefined && !usedAssets.has(aud.bgm.asset)) {
        throw storyboardError('C2V_STORYBOARD_AUDIO_REF',
          `audio.bgm references undeclared asset "${aud.bgm.asset}"`,
          { asset: aud.bgm.asset });
      }
      for (const token of findStagingMentions(aud.bgm.style)) {
        throw storyboardError('C2V_STORYBOARD_STAGING_MENTION',
          `audio.bgm.style must not contain @id mention (${token})`,
          { field: 'audio.bgm.style', token });
      }
    }
    const seenCueIds = new Set();
    for (const cue of aud.cues ?? []) {
      if (seenCueIds.has(cue.id)) {
        throw storyboardError('C2V_STORYBOARD_AUDIO_REF', `Duplicate audio cue id "${cue.id}"`, { id: cue.id });
      }
      seenCueIds.add(cue.id);
      if (cue.event === undefined && cue.beat === undefined) {
        throw storyboardError('C2V_STORYBOARD_AUDIO_REF',
          `Audio cue "${cue.id}" must reference at least one of event or beat`,
          { id: cue.id });
      }
      if (cue.event !== undefined && !eventById.has(cue.event)) {
        throw storyboardError('C2V_STORYBOARD_AUDIO_REF',
          `Audio cue "${cue.id}" references undeclared storyboard event "${cue.event}"`,
          { id: cue.id, event: cue.event });
      }
      if (cue.beat !== undefined && !beatIdSet.has(cue.beat)) {
        throw storyboardError('C2V_STORYBOARD_AUDIO_REF',
          `Audio cue "${cue.id}" references undeclared beat "${cue.beat}"`,
          { id: cue.id, beat: cue.beat });
      }
      if (cue.asset !== undefined && !usedAssets.has(cue.asset)) {
        throw storyboardError('C2V_STORYBOARD_AUDIO_REF',
          `Audio cue "${cue.id}" references undeclared asset "${cue.asset}"`,
          { id: cue.id, asset: cue.asset });
      }
      for (const token of findStagingMentions(cue.description)) {
        throw storyboardError('C2V_STORYBOARD_STAGING_MENTION',
          `audio.cues[${cue.id}].description must not contain @id mention (${token})`,
          { field: `audio.cues.${cue.id}.description`, token });
      }
    }
  }

  const globalKnownForReview = analysis.known
    .filter(k => k.scope === 'global')
    .map(k => ({ id: k.id, quote: k.quote }));

  return {
    ...identities,
    events: normalizedEvents,
    globalKnownForReview,
    rules: [...ruleIds],
  };
}

function refEntity(ref) {
  if (typeof ref !== 'string' || ref.startsWith('self.')) return null;
  const idx = ref.lastIndexOf('.');
  return idx > 0 ? ref.slice(0, idx) : null;
}

function exprBaseEventId(expr) {
  if (typeof expr !== 'string') return null;
  const m = expr.match(TIME_EXPR_RE);
  return m ? m[1] : null;
}

function resolveTimeValue(expr, compiledEvents, sbFrames, isEnd = false) {
  if (expr === undefined || expr === null) return isEnd ? sbFrames : 0;
  if (Number.isInteger(expr)) return expr;
  if (typeof expr === 'string' && compiledEvents) {
    const m = expr.match(TIME_EXPR_RE);
    if (m && compiledEvents[m[1]] !== undefined) {
      const val = compiledEvents[m[1]] + (m[2] !== undefined ? Number(m[2]) : 0);
      return isEnd ? Math.min(sbFrames, val) : val;
    }
  }
  return null;
}

function entityAabbAtFrame(snap, key) {
  const e = snap.entities?.[key];
  if (e) {
    if (e.visible === false) return null;
    const center = e.anchors.center;
    const vx = {
      x: (e.anchors.right.x - e.anchors.left.x) * 0.5,
      y: (e.anchors.right.y - e.anchors.left.y) * 0.5,
      z: ((e.anchors.right.z ?? 0) - (e.anchors.left.z ?? 0)) * 0.5,
    };
    const vy = {
      x: (e.anchors.bottom.x - e.anchors.top.x) * 0.5,
      y: (e.anchors.bottom.y - e.anchors.top.y) * 0.5,
      z: ((e.anchors.bottom.z ?? 0) - (e.anchors.top.z ?? 0)) * 0.5,
    };
    const vz =
      e.anchors.front && e.anchors.back
        ? {
            x: (e.anchors.front.x - e.anchors.back.x) * 0.5,
            y: (e.anchors.front.y - e.anchors.back.y) * 0.5,
            z: ((e.anchors.front.z ?? 0) - (e.anchors.back.z ?? 0)) * 0.5,
          }
        : { x: 0, y: 0, z: 0 };
    const hx = Math.abs(vx.x) + Math.abs(vy.x) + Math.abs(vz.x);
    const hy = Math.abs(vx.y) + Math.abs(vy.y) + Math.abs(vz.y);
    const hz = Math.abs(vx.z) + Math.abs(vy.z) + Math.abs(vz.z);
    const cz = center.z ?? 0;
    return {
      x0: center.x - hx,
      x1: center.x + hx,
      y0: center.y - hy,
      y1: center.y + hy,
      z0: cz - hz,
      z1: cz + hz,
    };
  }
  const l = snap.limbs?.[key];
  if (l && l.visible !== false) {
    const pts = [l.root, l.joint, l.end];
    return {
      x0: Math.min(pts[0].x, pts[1].x, pts[2].x),
      x1: Math.max(pts[0].x, pts[1].x, pts[2].x),
      y0: Math.min(pts[0].y, pts[1].y, pts[2].y),
      y1: Math.max(pts[0].y, pts[1].y, pts[2].y),
      z0: Math.min(pts[0].z ?? 0, pts[1].z ?? 0, pts[2].z ?? 0),
      z1: Math.max(pts[0].z ?? 0, pts[1].z ?? 0, pts[2].z ?? 0),
    };
  }
  return null;
}

function isNodeVisibleAtFrame(snap, key) {
  if (Object.hasOwn(snap.entities ?? {}, key)) return snap.entities[key]?.visible !== false;
  if (Object.hasOwn(snap.limbs ?? {}, key)) return snap.limbs[key]?.visible !== false;
  return false;
}

function aabbDistance(a, b) {
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
  const dz = Math.max(0, (a.z0 ?? 0) - (b.z1 ?? 0), (b.z0 ?? 0) - (a.z1 ?? 0));
  return Math.hypot(dx, dy, dz);
}

function isBfsConnected(nodes, adj, targets) {
  if (targets.length <= 1) return true;
  const start = targets[0];
  if (!nodes.has(start)) return false;
  const seen = new Set([start]);
  const q = [start];
  while (q.length) {
    const cur = q.shift();
    for (const nxt of adj.get(cur) ?? []) {
      if (!seen.has(nxt) && nodes.has(nxt)) {
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return targets.every(t => seen.has(t));
}

// L1 -> L2 consistency diagnostic audit (NOT a proof of semantic fidelity and NOT a verifier assertion gate).
// Hard-rejects ONLY structural clock / identity coverage mismatches.
// All event coverage, three-bucket traceability, graph connectivity, offstage dependency direction,
// after-order, orphan contact, and spatial proximity checks are returned as structured diagnostics.
export function auditRigAgainstStoryboard(storyboard, rigSpec, compiledRig = null, options = {}) {
  const windowTolerance = options.windowTolerance ?? 10;
  const proximityTolerance = options.proximityTolerance ?? 8;

  const sbFrames = storyboard.beats.at(-1).end;
  if (rigSpec.frames !== sbFrames) {
    throw storyboardError('C2V_STORYBOARD_CLOCK',
      `Layer 2 rig frames (${rigSpec.frames}) != Layer 1 storyboard frames (${sbFrames})`,
      { rigFrames: rigSpec.frames, storyboardFrames: sbFrames });
  }
  const ids = extractStoryboardIdentities(storyboard);
  const l1EntitySet = new Set(ids.entities);
  const rigEntities = new Set((rigSpec.entities ?? []).map(e => e.id));
  const rigEntitySpecById = new Map((rigSpec.entities ?? []).map(e => [e.id, e]));
  const rigLimbs = new Set((rigSpec.relations ?? []).filter(r => r.type === 'reach').map(r => r.limb));
  const allRigNodes = new Set([...rigEntities, ...rigLimbs]);
  const rigOwners = new Set([...allRigNodes].map(ownerOf));

  const missingEntities = ids.entities.filter(e => !rigEntities.has(e) && !rigOwners.has(e));
  const missingParts = ids.parts.filter(p => !rigEntities.has(p) && !rigLimbs.has(p));

  if (missingEntities.length || missingParts.length) {
    const missing = [...missingEntities, ...missingParts];
    throw storyboardError('C2V_STORYBOARD_COVERAGE',
      `Layer 2 rig omits semantic identity/part(s) declared in Layer 1 storyboard: ${missing.join(', ')}`,
      { missingEntities, missingParts });
  }

  const compiledEvents = compiledRig?.events ?? null;
  const resolveWhenSummary = (when) => {
    if (!when) return [0, sbFrames];
    if (!compiledEvents) return [...when];
    const s = resolveTimeValue(when[0], compiledEvents, sbFrames, false);
    const e = resolveTimeValue(when[1], compiledEvents, sbFrames, true);
    return [s ?? when[0], e ?? when[1]];
  };

  const resolveNumericWindow = (when) => {
    const [s, e] = resolveWhenSummary(when);
    return (Number.isInteger(s) && Number.isInteger(e)) ? [s, e] : null;
  };

  const resolveDriverWindow = (d) => {
    let s = 0;
    let e = sbFrames;
    if (d.when) {
      const rw = resolveNumericWindow(d.when);
      if (!rw) return null;
      s = Math.max(s, rw[0]);
      e = Math.min(e, rw[1]);
    }
    if (d.startEvent !== undefined) {
      const sv = resolveTimeValue(d.startEvent, compiledEvents, sbFrames, false);
      if (sv === null) return null;
      s = Math.max(s, sv);
    }
    if (d.stopEvent !== undefined) {
      const ev = resolveTimeValue(d.stopEvent, compiledEvents, sbFrames, true);
      if (ev === null) return null;
      e = Math.min(e, Math.min(sbFrames, ev + 1));
    }
    return [s, e];
  };

  // Preserve full relation partners, anchors, and windows so wrong-partner / wrong-window rigs produce distinct diagnostics
  const partParticipation = {};
  for (const p of ids.parts) {
    const rels = [];
    for (const r of rigSpec.relations ?? []) {
      const entries = [
        ['child', r.child, r.childAnchor ?? null],
        ['parent', r.parent, r.parentAnchor ?? null],
        ['entity', r.entity, null],
        ['limb', r.limb, null],
        ['target', refEntity(r.target), r.target ?? null],
        ['ref', refEntity(r.ref), r.ref ?? null],
        ['source', refEntity(r.source), r.source ?? null],
        ['startAnchor', refEntity(r.startAnchor), r.startAnchor ?? null],
        ['endAnchor', refEntity(r.endAnchor), r.endAnchor ?? null],
        ['rootAnchor', refEntity(r.rootAnchor), r.rootAnchor ?? null],
        ['targetAnchor', refEntity(r.targetAnchor), r.targetAnchor ?? null],
      ].filter(([, ent]) => Boolean(ent));
      const selfRoles = entries.filter(([, ent]) => ent === p).map(([k]) => k);
      if (!selfRoles.length) continue;
      const partners = [...new Set(entries.filter(([, ent]) => ent !== p).map(([, ent]) => ent))];
      const anchors = Object.fromEntries(entries.filter(([, , anc]) => anc).map(([k, , anc]) => [k, anc]));
      rels.push({
        id: r.id,
        type: r.type,
        role: selfRoles.join(','),
        partners,
        anchors,
        when: resolveWhenSummary(r.when),
      });
    }
    const evs = [];
    for (const ev of rigSpec.events ?? []) {
      if (ev.on_contact) {
        const ea = refEntity(ev.on_contact.a);
        const eb = refEntity(ev.on_contact.b);
        if (ea === p || eb === p) {
          evs.push({
            id: ev.id,
            partner: ea === p ? eb : ea,
            a: ev.on_contact.a,
            b: ev.on_contact.b,
            resolved: compiledEvents?.[ev.id] ?? null,
          });
        }
      }
    }
    const drvs = (rigSpec.drivers ?? [])
      .filter(d => refEntity(d.target) === p)
      .map(d => ({ id: d.id, target: d.target, kind: d.kind ?? 'keyframes', when: resolveWhenSummary(d.when) }));
    partParticipation[p] = { relations: rels, events: evs, drivers: drvs };
  }

  // Full-frame (every frame of every beat) bidirectional visibility audit against beat.present
  const offstageLingering = [];
  const missingPresence = [];
  if (typeof compiledRig === 'function') {
    for (const b of storyboard.beats) {
      const present = new Set(b.present);
      for (const owner of ids.entities) {
        const ownedKeys = [...rigEntities].filter(k => k === owner || k.startsWith(owner + '.'));
        if (!ownedKeys.length) continue;
        let visibleFrames = 0;
        let firstVisible = null;
        let lastVisible = null;
        for (let f = b.start; f < b.end; f++) {
          const snap = compiledRig(f);
          if (ownedKeys.some(k => snap.entities[k]?.visible !== false)) {
            visibleFrames++;
            if (firstVisible === null) firstVisible = f;
            lastVisible = f;
          }
        }
        if (!present.has(owner) && visibleFrames > 0) {
          offstageLingering.push({ beat: b.id, owner, visibleFrames, frameRange: [firstVisible, lastVisible] });
        } else if (present.has(owner) && visibleFrames === 0) {
          missingPresence.push({ beat: b.id, owner, beatRange: [b.start, b.end] });
        }
      }
    }
  }

  // P0-2: Direction-aware offstage dependency audit.
  // Hidden/offstage child staying attached to an onstage parent (e.g. W0303 F1 after f=458) is NEVER flagged.
  // ONLY an onstage visible entity depending on an offstage L1-declared parent/ref/anchor/source is flagged.
  const depEdges = [];
  const relationEntitiesOf = (r) => {
    const set = new Set();
    if (r.type === 'attach') { set.add(r.child); set.add(r.parent); }
    else if (r.type === 'align') { set.add(refEntity(r.target)); set.add(refEntity(r.ref)); }
    else if (r.type === 'span') {
      set.add(r.entity);
      const s = refEntity(r.startAnchor), e = refEntity(r.endAnchor);
      if (s) set.add(s);
      if (e) set.add(e);
    } else if (r.type === 'couple') { set.add(refEntity(r.target)); set.add(refEntity(r.source)); }
    else if (r.type === 'reach') {
      set.add(r.limb);
      const rt = refEntity(r.rootAnchor), tg = refEntity(r.targetAnchor);
      if (rt) set.add(rt);
      if (tg) set.add(tg);
    }
    set.delete(null);
    return [...set];
  };

  for (const r of rigSpec.relations ?? []) {
    const win = resolveNumericWindow(r.when);
    if (!win) continue;
    if (r.type === 'attach') {
      depEdges.push({ sourceKind: 'relation', sourceId: r.id, relationType: 'attach', dependent: r.child, dependency: r.parent, window: win });
    } else if (r.type === 'align') {
      depEdges.push({ sourceKind: 'relation', sourceId: r.id, relationType: 'align', dependent: refEntity(r.target), dependency: refEntity(r.ref), window: win });
    } else if (r.type === 'span') {
      for (const anc of [r.startAnchor, r.endAnchor]) {
        const dep = refEntity(anc);
        if (dep && dep !== r.entity) {
          depEdges.push({ sourceKind: 'relation', sourceId: r.id, relationType: 'span', dependent: r.entity, dependency: dep, window: win });
        }
      }
    } else if (r.type === 'couple') {
      depEdges.push({ sourceKind: 'relation', sourceId: r.id, relationType: 'couple', dependent: refEntity(r.target), dependency: refEntity(r.source), window: win });
    } else if (r.type === 'reach') {
      for (const anc of [r.rootAnchor, r.targetAnchor]) {
        const dep = refEntity(anc);
        if (dep) {
          depEdges.push({ sourceKind: 'relation', sourceId: r.id, relationType: 'reach', dependent: r.limb, dependency: dep, window: win });
        }
      }
    }
  }
  for (const d of rigSpec.drivers ?? []) {
    if ((d.kind ?? 'keyframes') !== 'keyframes' || !Array.isArray(d.keys)) continue;
    const win = resolveDriverWindow(d);
    if (!win) continue;
    const targetEnt = refEntity(d.target);
    const deps = new Set();
    for (const k of d.keys) {
      if (k?.[1] && typeof k[1] === 'object' && typeof k[1].to === 'string') {
        const toEnt = refEntity(k[1].to);
        if (toEnt && toEnt !== targetEnt) deps.add(toEnt);
      }
    }
    for (const dep of deps) {
      depEdges.push({ sourceKind: 'driver', sourceId: d.id, relationType: 'driver_anchor_target', dependent: targetEnt, dependency: dep, window: win });
    }
  }

  const offstageDependencies = [];
  for (const b of storyboard.beats) {
    const present = new Set(b.present);
    for (const edge of depEdges) {
      if (!edge.dependent || !edge.dependency) continue;
      const depOwner = ownerOf(edge.dependent);
      const srcOwner = ownerOf(edge.dependency);
      // Only flag when dependent is ON-STAGE and dependency is an L1-declared entity that is OFF-STAGE in this beat
      if (!present.has(depOwner)) continue;
      if (!l1EntitySet.has(srcOwner) || present.has(srcOwner)) continue;
      const oStart = Math.max(b.start, edge.window[0]);
      const oEnd = Math.min(b.end, edge.window[1]);
      if (oStart >= oEnd) continue;
      if (typeof compiledRig === 'function') {
        let activeFrames = 0;
        let firstF = null;
        let lastF = null;
        for (let f = oStart; f < oEnd; f++) {
          if (isNodeVisibleAtFrame(compiledRig(f), edge.dependent)) {
            activeFrames++;
            if (firstF === null) firstF = f;
            lastF = f;
          }
        }
        if (activeFrames > 0) {
          offstageDependencies.push({
            beat: b.id,
            sourceKind: edge.sourceKind,
            sourceId: edge.sourceId,
            relationType: edge.relationType,
            dependent: edge.dependent,
            dependency: edge.dependency,
            dependentOwner: depOwner,
            dependencyOwner: srcOwner,
            frames: activeFrames,
            frameRange: [firstF, lastF],
          });
        }
      } else {
        offstageDependencies.push({
          beat: b.id,
          sourceKind: edge.sourceKind,
          sourceId: edge.sourceId,
          relationType: edge.relationType,
          dependent: edge.dependent,
          dependency: edge.dependency,
          dependentOwner: depOwner,
          dependencyOwner: srcOwner,
          frames: oEnd - oStart,
          frameRange: [oStart, oEnd - 1],
        });
      }
    }
  }

  // P0-2: Build event consumption index for on_contact events (excluding orphan contacts from causal edges)
  const rigEvents = rigSpec.events ?? [];
  const rigEventById = new Map(rigEvents.map(e => [e.id, e]));
  const rigRelById = new Map((rigSpec.relations ?? []).map(r => [r.id, r]));

  const afterChildren = new Map();
  for (const ev of rigEvents) {
    if (ev.after?.event) {
      (afterChildren.get(ev.after.event) ?? afterChildren.set(ev.after.event, []).get(ev.after.event)).push(ev.id);
    }
  }
  const eventDescendants = (evId) => {
    const set = new Set([evId]);
    const q = [evId];
    while (q.length) {
      const cur = q.shift();
      for (const nxt of afterChildren.get(cur) ?? []) {
        if (!set.has(nxt)) {
          set.add(nxt);
          q.push(nxt);
        }
      }
    }
    return set;
  };

  // Collect all direct event consumers (drivers, relations, stateChanges)
  const directConsumersByEvent = new Map();
  const addConsumer = (evId, consumer) => {
    if (!evId) return;
    (directConsumersByEvent.get(evId) ?? directConsumersByEvent.set(evId, []).get(evId)).push(consumer);
  };
  for (const d of rigSpec.drivers ?? []) {
    const ent = refEntity(d.target);
    const owners = ent ? [ownerOf(ent)] : [];
    for (const [slot, expr] of [
      ['startEvent', d.startEvent],
      ['stopEvent', d.stopEvent],
      ['when[0]', d.when?.[0]],
      ['when[1]', d.when?.[1]],
    ]) {
      const base = exprBaseEventId(expr);
      if (base) addConsumer(base, { kind: 'driver', id: d.id, slot, target: ent, owners });
    }
  }
  for (const r of rigSpec.relations ?? []) {
    const ents = relationEntitiesOf(r);
    const owners = [...new Set(ents.map(ownerOf))];
    for (const [slot, expr] of [
      ['when[0]', r.when?.[0]],
      ['when[1]', r.when?.[1]],
      ['refFrame', r.refFrame],
    ]) {
      const base = exprBaseEventId(expr);
      if (base) addConsumer(base, { kind: 'relation', id: r.id, type: r.type, slot, owners });
    }
  }
  (rigSpec.stateChanges ?? []).forEach((sc, idx) => {
    const base = exprBaseEventId(sc.at);
    if (base) {
      addConsumer(base, {
        kind: 'stateChange',
        id: sc.id ?? `stateChange[${idx}]`,
        slot: 'at',
        target: sc.target,
        owners: [ownerOf(sc.target)],
      });
    }
  });

  const consumersForContact = (evId, allowedOwners) => {
    const desc = eventDescendants(evId);
    const matched = [];
    for (const dId of desc) {
      for (const c of directConsumersByEvent.get(dId) ?? []) {
        if (c.owners.some(o => allowedOwners.has(o))) {
          matched.push({ ...c, viaEvent: dId });
        }
      }
    }
    return matched;
  };

  const contactInfos = [];
  const orphanContacts = [];
  for (const ev of rigEvents) {
    if (!ev.on_contact) continue;
    const entA = refEntity(ev.on_contact.a);
    const entB = refEntity(ev.on_contact.b);
    if (!entA || !entB) continue;
    const contactOwners = new Set([ownerOf(entA), ownerOf(entB)]);
    const globalConsumers = consumersForContact(ev.id, contactOwners);
    const resolvedFrame = compiledEvents?.[ev.id] ?? null;
    const win = resolvedFrame !== null
      ? [resolvedFrame, resolvedFrame + 1]
      : resolveNumericWindow(ev.on_contact.when);
    const info = {
      id: ev.id,
      a: entA,
      b: entB,
      aRef: ev.on_contact.a,
      bRef: ev.on_contact.b,
      contactOwners,
      resolvedFrame,
      window: win,
      globalConsumers,
    };
    contactInfos.push(info);
    if (globalConsumers.length === 0) {
      orphanContacts.push({
        id: ev.id,
        a: ev.on_contact.a,
        b: ev.on_contact.b,
        resolvedFrame,
      });
    }
  }

  // Gather all L2 explicit realizes & unmanaged declarations
  const realizersByEvent = new Map();
  const addRealizer = (evId, item) => {
    (realizersByEvent.get(evId) ?? realizersByEvent.set(evId, []).get(evId)).push(item);
  };
  for (const ev of rigEvents) {
    for (const l1EvId of ev.realizes ?? []) {
      const ents = [];
      let subType = 'at';
      if (ev.on_contact) {
        subType = 'on_contact';
        const ea = refEntity(ev.on_contact.a), eb = refEntity(ev.on_contact.b);
        if (ea) ents.push(ea);
        if (eb) ents.push(eb);
      } else if (ev.on_release) {
        subType = 'on_release';
        const rel = rigRelById.get(ev.on_release);
        if (rel) ents.push(...relationEntitiesOf(rel));
      } else if (ev.after) {
        subType = 'after';
      }
      const f = compiledEvents?.[ev.id] ?? (Number.isInteger(ev.at) ? ev.at : null);
      addRealizer(l1EvId, {
        kind: 'event',
        id: ev.id,
        type: subType,
        entities: [...new Set(ents)],
        window: f !== null ? [f, f + 1] : null,
        triggerFrame: f,
      });
    }
  }
  for (const r of rigSpec.relations ?? []) {
    for (const l1EvId of r.realizes ?? []) {
      addRealizer(l1EvId, {
        kind: 'relation',
        id: r.id,
        type: r.type,
        entities: relationEntitiesOf(r),
        window: resolveNumericWindow(r.when),
      });
    }
  }
  for (const d of rigSpec.drivers ?? []) {
    for (const l1EvId of d.realizes ?? []) {
      const targetEnt = refEntity(d.target);
      const ents = targetEnt ? [targetEnt] : [];
      if ((d.kind ?? 'keyframes') === 'keyframes' && Array.isArray(d.keys)) {
        for (const k of d.keys) {
          if (k?.[1] && typeof k[1] === 'object' && typeof k[1].to === 'string') {
            const toEnt = refEntity(k[1].to);
            if (toEnt) ents.push(toEnt);
          }
        }
      }
      addRealizer(l1EvId, {
        kind: 'driver',
        id: d.id,
        type: d.kind ?? 'keyframes',
        entities: [...new Set(ents)],
        window: resolveDriverWindow(d),
      });
    }
  }
  (rigSpec.stateChanges ?? []).forEach((sc, idx) => {
    for (const l1EvId of sc.realizes ?? []) {
      const f = resolveTimeValue(sc.at, compiledEvents, sbFrames, false);
      addRealizer(l1EvId, {
        kind: 'stateChange',
        id: sc.id ?? `stateChange[${idx}]`,
        type: 'stateChange',
        entities: [sc.target],
        window: f !== null ? [f, f + 1] : null,
        triggerFrame: f,
        atRaw: sc.at,
        isAbsoluteFrame: Number.isInteger(sc.at),
      });
    }
  });

  const unmanagedMap = new Map();
  for (const u of rigSpec.unmanaged ?? []) {
    unmanagedMap.set(u.event, u.reason);
  }

  // Build reusable candidate undirected edges from relations, on_release, and anchor-target drivers
  const baseGraphEdges = [];
  for (const r of rigSpec.relations ?? []) {
    const win = resolveNumericWindow(r.when);
    if (!win) continue;
    if (r.type === 'attach') {
      baseGraphEdges.push({ id: r.id, type: 'attach', u: r.child, v: r.parent, window: win });
    } else if (r.type === 'align') {
      baseGraphEdges.push({ id: r.id, type: 'align', u: refEntity(r.target), v: refEntity(r.ref), window: win });
    } else if (r.type === 'span') {
      for (const anc of [r.startAnchor, r.endAnchor]) {
        const dep = refEntity(anc);
        if (dep && dep !== r.entity) baseGraphEdges.push({ id: r.id, type: 'span', u: r.entity, v: dep, window: win });
      }
    } else if (r.type === 'couple') {
      baseGraphEdges.push({ id: r.id, type: 'couple', u: refEntity(r.target), v: refEntity(r.source), window: win });
    } else if (r.type === 'reach') {
      for (const anc of [r.rootAnchor, r.targetAnchor]) {
        const dep = refEntity(anc);
        if (dep) baseGraphEdges.push({ id: r.id, type: 'reach', u: r.limb, v: dep, window: win });
      }
    }
  }
  for (const ev of rigEvents) {
    if (!ev.on_release) continue;
    const rel = rigRelById.get(ev.on_release);
    const f = compiledEvents?.[ev.id] ?? null;
    if (!rel || f === null) continue;
    const ents = relationEntitiesOf(rel);
    for (let i = 1; i < ents.length; i++) {
      baseGraphEdges.push({ id: ev.id, type: 'on_release', u: ents[0], v: ents[i], window: [f, f + 1], isReleaseEvent: true });
    }
  }
  for (const d of rigSpec.drivers ?? []) {
    if ((d.kind ?? 'keyframes') !== 'keyframes' || !Array.isArray(d.keys)) continue;
    const win = resolveDriverWindow(d);
    if (!win) continue;
    const targetEnt = refEntity(d.target);
    const deps = new Set();
    for (const k of d.keys) {
      if (k?.[1] && typeof k[1] === 'object' && typeof k[1].to === 'string') {
        const toEnt = refEntity(k[1].to);
        if (toEnt && toEnt !== targetEnt) deps.add(toEnt);
      }
    }
    for (const dep of deps) {
      baseGraphEdges.push({ id: d.id, type: 'driver_anchor_target', u: targetEnt, v: dep, window: win });
    }
  }

  // Analyze L1 events into three buckets (managed / declaredUnmanaged / silentUnmanaged)
  const l1Events = normalizeBeatEvents(storyboard);
  const l1EventIds = new Set(l1Events.map(e => e.id));
  const knownIdSet = new Set((storyboard.analysis?.known ?? []).map(k => k.id));
  const choiceIdSet = new Set((storyboard.analysis?.choices ?? []).map(c => c.id));

  const strayRealizes = [];
  for (const [evId, items] of realizersByEvent) {
    if (!l1EventIds.has(evId)) strayRealizes.push({ event: evId, realizers: items.map(x => `${x.kind}:${x.id}`) });
  }
  const strayUnmanaged = [];
  for (const [evId, reason] of unmanagedMap) {
    if (!l1EventIds.has(evId)) strayUnmanaged.push({ event: evId, reason });
  }
  const conflictingDeclarations = [];

  const managed = [];
  const declaredUnmanaged = [];
  const silentUnmanaged = [];
  const multiSubjectUnmanagedForReview = [];
  const resolvedStartByEvent = new Map();

  const resolveKeysForParticipant = (p) => {
    if (allRigNodes.has(p)) return [p];
    const owned = [...allRigNodes].filter(k => ownerOf(k) === p);
    return owned;
  };

  for (const ev of l1Events) {
    const realizers = realizersByEvent.get(ev.id) ?? [];
    const unmanagedReason = unmanagedMap.get(ev.id) ?? null;
    if (realizers.length > 0 && unmanagedReason !== null) {
      conflictingDeclarations.push({ event: ev.id, reason: unmanagedReason, realizers: realizers.map(r => `${r.kind}:${r.id}`) });
    }

    const subjectOwners = [...new Set(ev.participants.map(ownerOf))];
    const subjectOwnerSet = new Set(subjectOwners);
    const isMultiSubject = subjectOwners.length >= 2;
    const sourceKinds = ev.source.map(s => (knownIdSet.has(s) ? 'known' : choiceIdSet.has(s) ? 'choice' : 'rule'));

    const wLo = ev.start - windowTolerance;
    const wHi = ev.end + windowTolerance;

    const windowOverlaps = (win) => win && win[0] <= wHi && win[1] > wLo;
    const windowReleases = (win) => win && win[1] < sbFrames && win[1] >= wLo && win[1] <= wHi;

    // Allowed nodes: any part of event subjects OR an off-L1 helper entity that is INVISIBLE (visible === false)
    // throughout the beat window. Visible off-L1 entities (e.g. a second floor "ground2") and L1-declared third parties are FORBIDDEN.
    const helperInvisibleCache = new Map();
    const isInvisibleOffL1Helper = (node) => {
      if (!node) return false;
      const own = ownerOf(node);
      if (l1EntitySet.has(own)) return false;
      if (helperInvisibleCache.has(node)) return helperInvisibleCache.get(node);
      let invisible = false;
      if (typeof compiledRig === 'function') {
        const checkStart = Math.max(0, ev.start);
        const checkEnd = Math.min(sbFrames - 1, Math.max(ev.start, ev.end - 1));
        invisible = true;
        for (let f = checkStart; f <= checkEnd; f++) {
          if (isNodeVisibleAtFrame(compiledRig(f), node)) {
            invisible = false;
            break;
          }
        }
      } else {
        const specEnt = rigEntitySpecById.get(node);
        const everTurnedVisible = (rigSpec.stateChanges ?? []).some(sc => sc.target === node && sc.visible === true);
        invisible = Boolean(specEnt && specEnt.visible === false && !everTurnedVisible);
      }
      helperInvisibleCache.set(node, invisible);
      return invisible;
    };

    const isAllowedNode = (node) => {
      if (!node) return false;
      const own = ownerOf(node);
      if (subjectOwnerSet.has(own)) return true;
      return isInvisibleOffL1Helper(node);
    };

    // Assemble edges in beat window (± windowTolerance)
    const activeEdges = [];
    const evOrphanContacts = [];
    let releaseDetected = false;
    let hasOnReleaseEvent = false;
    let hasContactTrigger = false;

    for (const edge of baseGraphEdges) {
      if (!edge.u || !edge.v) continue;
      if (!isAllowedNode(edge.u) || !isAllowedNode(edge.v)) continue;
      const overlaps = windowOverlaps(edge.window);
      const releases = Boolean(edge.isReleaseEvent && overlaps) || windowReleases(edge.window);
      if (!overlaps && !releases) continue;
      if (releases) releaseDetected = true;
      if (edge.isReleaseEvent && overlaps) hasOnReleaseEvent = true;
      const isPersistent = (edge.type === 'attach' || edge.type === 'align') &&
        edge.window[0] < wLo && edge.window[1] > wHi;
      activeEdges.push({ ...edge, releases, isPersistent });
    }

    for (const ci of contactInfos) {
      if (!isAllowedNode(ci.a) || !isAllowedNode(ci.b)) continue;
      if (!windowOverlaps(ci.window)) continue;
      const allowedConsumerOwners = new Set([...ci.contactOwners, ...subjectOwners]);
      const consumers = consumersForContact(ci.id, allowedConsumerOwners);
      if (consumers.length === 0) {
        evOrphanContacts.push({ id: ci.id, a: ci.aRef, b: ci.bRef, resolvedFrame: ci.resolvedFrame });
        continue;
      }
      hasContactTrigger = true;
      activeEdges.push({
        id: ci.id,
        type: 'on_contact',
        u: ci.a,
        v: ci.b,
        window: ci.window,
        releases: false,
        isPersistent: false,
        consumers: consumers.map(c => `${c.kind}:${c.id}`),
      });
    }

    // 1. Subject-merged connectivity (collapsing nodes of each subject owner, keeping off-L1 helpers distinct)
    const subjNodeOf = (node) => {
      const own = ownerOf(node);
      return subjectOwnerSet.has(own) ? own : `helper:${node}`;
    };
    const subjNodes = new Set(subjectOwners);
    const subjAdj = new Map();
    const addSubjEdge = (a, b) => {
      subjNodes.add(a);
      subjNodes.add(b);
      (subjAdj.get(a) ?? subjAdj.set(a, new Set()).get(a)).add(b);
      (subjAdj.get(b) ?? subjAdj.set(b, new Set()).get(b)).add(a);
    };
    for (const edge of activeEdges) {
      const sa = subjNodeOf(edge.u);
      const sb = subjNodeOf(edge.v);
      if (sa !== sb) addSubjEdge(sa, sb);
    }
    const connected = isBfsConnected(subjNodes, subjAdj, subjectOwners);

    // Track invisible off-L1 helper entities actually bridging >= 2 distinct subjects in this event
    const prunedAdj = new Map([...subjAdj.entries()].map(([k, s]) => [k, new Set(s)]));
    let pruned = true;
    while (pruned) {
      pruned = false;
      for (const [k, nbrs] of prunedAdj) {
        if (!k.startsWith('helper:')) continue;
        if (nbrs.size < 2) {
          for (const n of nbrs) prunedAdj.get(n)?.delete(k);
          prunedAdj.delete(k);
          pruned = true;
        }
      }
    }
    const viaHelpersSet = new Set();
    const seenBridgeComp = new Set();
    for (const own of subjectOwners) {
      if (seenBridgeComp.has(own) || !prunedAdj.has(own)) continue;
      const comp = new Set([own]);
      const q = [own];
      while (q.length) {
        const cur = q.shift();
        for (const nxt of prunedAdj.get(cur) ?? []) {
          if (!comp.has(nxt)) {
            comp.add(nxt);
            q.push(nxt);
          }
        }
      }
      for (const x of comp) seenBridgeComp.add(x);
      const subjInComp = [...comp].filter(x => subjectOwnerSet.has(x));
      if (subjInComp.length >= 2) {
        for (const x of comp) {
          if (x.startsWith('helper:')) viaHelpersSet.add(x.slice(7));
        }
      }
    }
    const viaHelpers = [...viaHelpersSet].sort();

    // 2. Part-level connectivity (unmerged rig entities/limbs, still allowing same-subject intermediates & off-L1 helpers)
    const partNodes = new Set([...allRigNodes].filter(isAllowedNode));
    const partAdj = new Map();
    const addPartEdge = (a, b) => {
      partNodes.add(a);
      partNodes.add(b);
      (partAdj.get(a) ?? partAdj.set(a, new Set()).get(a)).add(b);
      (partAdj.get(b) ?? partAdj.set(b, new Set()).get(b)).add(a);
    };
    for (const edge of activeEdges) {
      if (edge.u !== edge.v) addPartEdge(edge.u, edge.v);
    }
    let partConnected = true;
    if (ev.participants.length >= 2) {
      const pSets = ev.participants.map(resolveKeysForParticipant);
      if (pSets.some(s => s.length === 0)) {
        partConnected = false;
      } else {
        // Check if there exists a connected component intersecting every participant's key set
        const compSeen = new Set();
        partConnected = false;
        for (const seed of pSets[0]) {
          if (compSeen.has(seed)) continue;
          const comp = new Set([seed]);
          const q = [seed];
          while (q.length) {
            const cur = q.shift();
            for (const nxt of partAdj.get(cur) ?? []) {
              if (!comp.has(nxt) && partNodes.has(nxt)) {
                comp.add(nxt);
                q.push(nxt);
              }
            }
          }
          for (const x of comp) compSeen.add(x);
          if (pSets.every(s => s.some(k => comp.has(k)))) {
            partConnected = true;
            break;
          }
        }
      }
    }

    // Cross-subject persistent-only & carrying-shortcut diagnostics
    const crossSubjectEdges = activeEdges.filter(e => subjNodeOf(e.u) !== subjNodeOf(e.v));
    const windowScopedCrossSubjectEdges = crossSubjectEdges.filter(e => !e.isPersistent);
    const crossSubjectEdgesPersistentOnly = isMultiSubject && connected && windowScopedCrossSubjectEdges.length === 0;

    // Realizer checks & P0-3 start timestamp resolution (NEVER guess frame 0 from pre-existing persistent attachments)
    const outOfWindowRealizers = [];
    const unresolvableRealizers = [];
    const unrelatedRealizers = [];
    const absoluteFrameRealizerStateChanges = [];
    const orphanRealizerContacts = [];
    const realizedStartCandidates = [];
    let realizedRelationRelease = false;
    let realizedOnReleaseEvent = false;

    for (const rz of realizers) {
      const touchesSubject = rz.entities.length === 0 || rz.entities.some(ent => subjectOwnerSet.has(ownerOf(ent)));
      if (!touchesSubject) unrelatedRealizers.push(`${rz.kind}:${rz.id}`);

      if (!rz.window) {
        unresolvableRealizers.push(`${rz.kind}:${rz.id}`);
      } else {
        const rzOverlaps = windowOverlaps(rz.window);
        const rzReleases = rz.kind === 'relation' && windowReleases(rz.window);
        if (rzReleases) realizedRelationRelease = true;
        if (rz.kind === 'event' && rz.type === 'on_release' && rzOverlaps) realizedOnReleaseEvent = true;
        if (!rzOverlaps && !rzReleases) {
          outOfWindowRealizers.push({ ref: `${rz.kind}:${rz.id}`, window: rz.window });
        }
      }
      if (rz.kind === 'stateChange' && rz.isAbsoluteFrame) {
        absoluteFrameRealizerStateChanges.push({ id: rz.id, target: rz.entities[0], at: rz.atRaw });
      }
      if (rz.kind === 'event' && rz.type === 'on_contact') {
        const ci = contactInfos.find(x => x.id === rz.id);
        if (ci) {
          const allowedConsumerOwners = new Set([...ci.contactOwners, ...subjectOwners]);
          if (consumersForContact(ci.id, allowedConsumerOwners).length === 0) {
            orphanRealizerContacts.push(ci.id);
          }
        }
      }

      // Compute P0-3 timestamp strictly from realizers (NEVER guess from pre-existing persistent relations/drivers!)
      if (rz.kind === 'event' || rz.kind === 'stateChange') {
        if (Number.isInteger(rz.triggerFrame)) realizedStartCandidates.push(rz.triggerFrame);
      } else if (rz.kind === 'driver') {
        if (rz.window && Number.isInteger(rz.window[0]) && rz.window[0] >= wLo) {
          realizedStartCandidates.push(rz.window[0]);
        }
      } else if (rz.kind === 'relation') {
        if (rz.window && Number.isInteger(rz.window[0])) {
          const [rs, re] = rz.window;
          if (rs < wLo) {
            if (windowReleases(rz.window)) realizedStartCandidates.push(re);
            // Otherwise pre-existing persistent relation: do not guess onset frame!
          } else {
            realizedStartCandidates.push(rs);
          }
        }
      }
    }

    const resolvedStartFrame = realizedStartCandidates.length ? Math.min(...realizedStartCandidates) : null;
    resolvedStartByEvent.set(ev.id, resolvedStartFrame);

    // Causal trigger & carrying shortcut evaluated independently so an unrelated boundary release never masks a carrying shortcut!
    const hasEventDrivenStateChange = realizers.some(r => r.kind === 'stateChange' && !r.isAbsoluteFrame);
    const hasExplicitReleaseTrigger = hasOnReleaseEvent || realizedOnReleaseEvent || realizedRelationRelease;
    const hasCausalTrigger = hasContactTrigger || hasExplicitReleaseTrigger || hasEventDrivenStateChange;
    const hasNonPersistentCrossSubjectRealizer = realizers.some(r =>
      r.kind === 'relation' &&
      r.window &&
      !(r.window[0] < wLo && r.window[1] > wHi) &&
      new Set(r.entities.map(ownerOf)).size >= 2
    );
    const carryingShortcutSuspect = Boolean(
      isMultiSubject &&
      crossSubjectEdgesPersistentOnly &&
      !hasContactTrigger &&
      !hasOnReleaseEvent &&
      !realizedOnReleaseEvent &&
      !hasEventDrivenStateChange &&
      !hasNonPersistentCrossSubjectRealizer &&
      (
        realizers.length === 0 ||
        absoluteFrameRealizerStateChanges.length > 0 ||
        realizers.every(r => r.kind === 'relation' && r.window && r.window[0] < wLo && r.window[1] > wHi)
      )
    );

    // Unresolvable realizer windows produce inBeatWindow: null (NEVER falsely true)
    let inBeatWindow;
    if (realizers.length > 0) {
      const hasResolvedHit = realizers.some(r =>
        r.window && (windowOverlaps(r.window) || (r.kind === 'relation' && windowReleases(r.window)))
      );
      if (hasResolvedHit) inBeatWindow = true;
      else if (unresolvableRealizers.length > 0) inBeatWindow = null;
      else inBeatWindow = false;
    } else {
      inBeatWindow = activeEdges.length > 0;
    }

    // Relation/mechanism type breakdown (clearly distinguishes attach vs on_contact vs span vs align vs reach!)
    const relationTypes = [...new Set([
      ...crossSubjectEdges.map(e => e.type),
      ...realizers.map(r => (r.kind === 'driver' ? `driver:${r.type}` : r.type)),
    ])].sort();

    // P1: Solved-space AABB proximity necessary condition for cross-subject events.
    // Computed ONLY over co-visible frames; if no co-visible frames link the subjects, returns status: 'no_co_visible_frames', ok: null (no false alarm).
    let proximity = {
      checked: false,
      status: 'not_applicable',
      ok: null,
      tolerancePx: proximityTolerance,
      minDistancePx: null,
      medianDistancePx: null,
      withinToleranceRatio: null,
      bestFrame: null,
      scanRange: null,
      subjectPairs: [],
      namedPartPairs: [],
    };
    if (typeof compiledRig === 'function' && isMultiSubject) {
      const hasCoreRealizerOverlap = realizers.length === 0 || realizers.some(r =>
        r.window && (r.window[0] < ev.end && r.window[1] > ev.start)
      );
      const useToleranceMargin = !hasCoreRealizerOverlap;
      const fLo = Math.max(0, useToleranceMargin ? wLo : ev.start);
      const fHi = Math.min(sbFrames - 1, useToleranceMargin ? wHi : ev.end - 1);

      // Keys representing each subject in this event:
      // If L1 explicitly named specific part(s) of subject S, restrict S to those named part(s) (catches paw u: 0.96 -> 0.85!).
      const subjectKeys = new Map();
      for (const owner of subjectOwners) {
        const explicitParts = ev.participants.filter(p => p.includes('.') && ownerOf(p) === owner);
        if (explicitParts.length) {
          subjectKeys.set(owner, explicitParts);
        } else {
          subjectKeys.set(owner, resolveKeysForParticipant(owner));
        }
      }

      const subjectPairs = [];
      for (let i = 0; i < subjectOwners.length; i++) {
        for (let j = i + 1; j < subjectOwners.length; j++) {
          const sa = subjectOwners[i], sb = subjectOwners[j];
          const ka = subjectKeys.get(sa) ?? [];
          const kb = subjectKeys.get(sb) ?? [];
          let minDist = Infinity;
          let bestF = null;
          const frameDists = [];
          for (let f = fLo; f <= fHi; f++) {
            const snap = compiledRig(f);
            let frameMin = Infinity;
            for (const a of ka) {
              const ba = entityAabbAtFrame(snap, a);
              if (!ba) continue;
              for (const b of kb) {
                const bb = entityAabbAtFrame(snap, b);
                if (!bb) continue;
                const d = aabbDistance(ba, bb);
                if (d < frameMin) frameMin = d;
              }
            }
            if (Number.isFinite(frameMin)) {
              frameDists.push(frameMin);
              if (frameMin < minDist) {
                minDist = frameMin;
                bestF = f;
              }
            }
          }
          const coVisibleFrames = frameDists.length;
          const sortedD = [...frameDists].sort((x, y) => x - y);
          const medianD = sortedD.length ? sortedD[Math.floor(sortedD.length / 2)] : null;
          const withinCount = frameDists.filter(d => d <= proximityTolerance + 1e-6).length;
          const withinTol = coVisibleFrames > 0 ? (minDist <= proximityTolerance + 1e-6) : null;
          subjectPairs.push({
            a: sa,
            b: sb,
            coVisibleFrames,
            minDistancePx: coVisibleFrames > 0 ? +minDist.toFixed(2) : null,
            medianDistancePx: medianD !== null ? +medianD.toFixed(2) : null,
            withinToleranceRatio: coVisibleFrames > 0 ? +(withinCount / coVisibleFrames).toFixed(3) : null,
            bestFrame: bestF,
            withinTolerance: withinTol,
            status: coVisibleFrames === 0 ? 'no_co_visible_frames' : (withinTol ? 'ok' : 'exceeded'),
          });
        }
      }

      // Named cross-subject participant pairs (exposes part-level gap e.g. clamp <-> chestnut.paw even if body is also listed)
      const namedPartPairs = [];
      for (let i = 0; i < ev.participants.length; i++) {
        for (let j = i + 1; j < ev.participants.length; j++) {
          const pa = ev.participants[i], pb = ev.participants[j];
          if (ownerOf(pa) === ownerOf(pb)) continue;
          const ka = resolveKeysForParticipant(pa);
          const kb = resolveKeysForParticipant(pb);
          let minDist = Infinity;
          let bestF = null;
          let maxDistInWindow = 0;
          let maxDistFrame = null;
          let coVisibleFrames = 0;
          for (let f = fLo; f <= fHi; f++) {
            const snap = compiledRig(f);
            let frameMin = Infinity;
            for (const a of ka) {
              const ba = entityAabbAtFrame(snap, a);
              if (!ba) continue;
              for (const b of kb) {
                const bb = entityAabbAtFrame(snap, b);
                if (!bb) continue;
                const d = aabbDistance(ba, bb);
                if (d < frameMin) frameMin = d;
              }
            }
            if (Number.isFinite(frameMin)) {
              coVisibleFrames++;
              if (frameMin < minDist) { minDist = frameMin; bestF = f; }
              if (frameMin > maxDistInWindow) { maxDistInWindow = frameMin; maxDistFrame = f; }
            }
          }
          namedPartPairs.push({
            a: pa,
            b: pb,
            coVisibleFrames,
            minDistancePx: coVisibleFrames > 0 ? +minDist.toFixed(2) : null,
            bestFrame: bestF,
            maxDistancePx: coVisibleFrames > 0 ? +maxDistInWindow.toFixed(2) : null,
            maxDistanceFrame: maxDistFrame,
            withinTolerance: coVisibleFrames > 0 ? (minDist <= proximityTolerance + 1e-6) : null,
          });
        }
      }

      // Check whether subjects have any co-visible spanning path at all before judging proximity!
      const proxNodes = new Set(subjectOwners);
      const coVisibleAdj = new Map();
      const proxAdj = new Map();
      for (const sp of subjectPairs) {
        if (sp.coVisibleFrames > 0) {
          (coVisibleAdj.get(sp.a) ?? coVisibleAdj.set(sp.a, new Set()).get(sp.a)).add(sp.b);
          (coVisibleAdj.get(sp.b) ?? coVisibleAdj.set(sp.b, new Set()).get(sp.b)).add(sp.a);
        }
        if (sp.withinTolerance === true) {
          (proxAdj.get(sp.a) ?? proxAdj.set(sp.a, new Set()).get(sp.a)).add(sp.b);
          (proxAdj.get(sp.b) ?? proxAdj.set(sp.b, new Set()).get(sp.b)).add(sp.a);
        }
      }
      const hasCoVisibleSpan = isBfsConnected(proxNodes, coVisibleAdj, subjectOwners);
      const proxConnected = hasCoVisibleSpan ? isBfsConnected(proxNodes, proxAdj, subjectOwners) : null;

      // Compute minimum spanning bottleneck distance across co-visible subject pairs (Kruskal)
      const sortedPairs = [...subjectPairs].filter(p => p.minDistancePx !== null).sort((x, y) => x.minDistancePx - y.minDistancePx);
      const parent = new Map(subjectOwners.map(o => [o, o]));
      const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
      let bottleneck = 0;
      let bottleneckMedian = 0;
      let bottleneckRatio = 1;
      let bottleneckFrame = null;
      let merges = 0;
      for (const sp of sortedPairs) {
        const ra = find(sp.a), rb = find(sp.b);
        if (ra !== rb) {
          parent.set(ra, rb);
          bottleneck = Math.max(bottleneck, sp.minDistancePx);
          if (sp.medianDistancePx !== null) bottleneckMedian = Math.max(bottleneckMedian, sp.medianDistancePx);
          if (sp.withinToleranceRatio !== null) bottleneckRatio = Math.min(bottleneckRatio, sp.withinToleranceRatio);
          bottleneckFrame = sp.bestFrame;
          merges++;
        }
      }
      const allReachable = merges === subjectOwners.length - 1;
      proximity = {
        checked: true,
        status: !hasCoVisibleSpan ? 'no_co_visible_frames' : (proxConnected ? 'ok' : 'exceeded'),
        ok: proxConnected,
        tolerancePx: proximityTolerance,
        minDistancePx: allReachable ? +bottleneck.toFixed(2) : null,
        medianDistancePx: allReachable ? +bottleneckMedian.toFixed(2) : null,
        withinToleranceRatio: allReachable ? +bottleneckRatio.toFixed(3) : null,
        bestFrame: allReachable ? bottleneckFrame : null,
        scanRange: [fLo, fHi],
        subjectPairs,
        namedPartPairs,
      };
    }

    const baseEntry = {
      id: ev.id,
      beat: ev.beat,
      beatWindow: [ev.start, ev.end],
      participants: ev.participants,
      subjectOwners,
      isMultiSubject,
      source: ev.source,
      sourceKinds,
      summary: ev.summary,
      resolvedStartFrame,
      connected,
      partConnected,
      viaHelpers,
      inBeatWindow,
      releaseDetected,
      hasContactTrigger,
      hasCausalTrigger,
      crossSubjectEdgesPersistentOnly,
      carryingShortcutSuspect,
      relationTypes,
      orphanContacts: evOrphanContacts,
      proximity,
    };

    if (realizers.length > 0) {
      const issues = [];
      if (inBeatWindow === false) issues.push('out_of_beat_window');
      if (unresolvableRealizers.length > 0 || inBeatWindow === null) issues.push('unresolvable_realizer_window');
      if (outOfWindowRealizers.length > 0) issues.push('realizer_outside_beat_window');
      if (unrelatedRealizers.length > 0) issues.push('unrelated_realizer');
      if (orphanRealizerContacts.length > 0) issues.push('orphan_realizer_contact');
      if (isMultiSubject && !connected) issues.push('participants_disconnected');
      if (isMultiSubject && proximity.checked && proximity.ok === false) issues.push('proximity_exceeded');
      if (carryingShortcutSuspect) issues.push('carrying_shortcut_suspect');
      if (unmanagedReason !== null) issues.push('conflicting_unmanaged_declaration');
      managed.push({
        ...baseEntry,
        bucket: 'managed',
        consistent: issues.length === 0,
        issues,
        realizers: realizers.map(r => ({ kind: r.kind, id: r.id, type: r.type, entities: r.entities, window: r.window })),
        outOfWindowRealizers,
        unresolvableRealizers,
        unrelatedRealizers,
        absoluteFrameRealizerStateChanges,
        orphanRealizerContacts,
      });
    } else if (unmanagedReason !== null) {
      const entry = {
        ...baseEntry,
        bucket: 'declaredUnmanaged',
        reason: unmanagedReason,
      };
      declaredUnmanaged.push(entry);
      if (isMultiSubject) {
        multiSubjectUnmanagedForReview.push({
          id: ev.id,
          beat: ev.beat,
          bucket: 'declaredUnmanaged',
          participants: ev.participants,
          subjectOwners,
          source: ev.source,
          reason: unmanagedReason,
          summary: ev.summary,
        });
      }
    } else {
      const entry = {
        ...baseEntry,
        bucket: 'silentUnmanaged',
      };
      silentUnmanaged.push(entry);
      if (isMultiSubject) {
        multiSubjectUnmanagedForReview.push({
          id: ev.id,
          beat: ev.beat,
          bucket: 'silentUnmanaged',
          participants: ev.participants,
          subjectOwners,
          source: ev.source,
          reason: null,
          summary: ev.summary,
        });
      }
    }
  }

  // P0-3: Event after temporal ordering checks strictly from L2 realizes start/trigger frames
  const afterChecks = [];
  for (const ev of l1Events) {
    for (const prereqId of ev.after) {
      const evStart = resolvedStartByEvent.get(ev.id) ?? null;
      const prereqStart = resolvedStartByEvent.get(prereqId) ?? null;
      if (evStart === null || prereqStart === null) {
        afterChecks.push({
          event: ev.id,
          after: prereqId,
          status: 'unverified',
          eventStart: evStart,
          prereqStart,
          reason: evStart === null && prereqStart === null
            ? 'both_unmapped'
            : (evStart === null ? 'event_unmapped' : 'prereq_unmapped'),
        });
      } else if (evStart < prereqStart) {
        afterChecks.push({
          event: ev.id,
          after: prereqId,
          status: 'inverted',
          eventStart: evStart,
          prereqStart,
          deltaFrames: evStart - prereqStart,
        });
      } else {
        afterChecks.push({
          event: ev.id,
          after: prereqId,
          status: 'ok',
          eventStart: evStart,
          prereqStart,
          deltaFrames: evStart - prereqStart,
          sameFrame: evStart === prereqStart,
        });
      }
    }
  }

  // Reflect inverted afterChecks onto managed event issues & consistent counts
  const managedById = new Map(managed.map(m => [m.id, m]));
  for (const ac of afterChecks) {
    if (ac.status === 'inverted') {
      const m = managedById.get(ac.event);
      if (m && !m.issues.includes('after_order_inverted')) {
        m.issues.push('after_order_inverted');
        m.consistent = false;
      }
    }
  }
  const consistentCount = managed.filter(m => m.consistent).length;
  const inconsistentCount = managed.length - consistentCount;

  // P1-3: Explicit read-only audit of attach relations relaxing maxJump > 4 (only justified near beat cut boundaries).
  const beatBoundaries = [...new Set((storyboard.beats ?? []).flatMap(b => [b.start, b.end]))].sort((a, b) => a - b);
  const relaxedHandoffs = [];
  for (const r of rigSpec.relations ?? []) {
    if (r.type !== 'attach') continue;
    const maxJump = Number(r.maxJump);
    if (!Number.isFinite(maxJump) || maxJump <= 4) continue;
    const win = resolveNumericWindow(r.when);
    const startFrame = win ? win[0] : (Number.isInteger(r.when?.[0]) ? r.when[0] : null);
    let nearestBeatBoundary = null;
    let distanceToBoundaryFrames = null;
    let nearBeatBoundary = false;
    let beatTransition = null;
    if (Number.isInteger(startFrame) && beatBoundaries.length > 0) {
      let bestBoundary = beatBoundaries[0];
      let bestDist = Math.abs(startFrame - bestBoundary);
      for (const bnd of beatBoundaries) {
        const d = Math.abs(startFrame - bnd);
        if (d < bestDist) {
          bestDist = d;
          bestBoundary = bnd;
        }
      }
      nearestBeatBoundary = bestBoundary;
      distanceToBoundaryFrames = bestDist;
      nearBeatBoundary = bestDist <= 2;

      const curBeat = (storyboard.beats ?? []).find(b => startFrame >= b.start && startFrame < b.end)
        ?? storyboard.beats?.at(-1)
        ?? null;
      if (nearBeatBoundary && nearestBeatBoundary > 0) {
        const prevBeat = (storyboard.beats ?? []).find(b => b.end === nearestBeatBoundary) ?? null;
        const nextBeat = (storyboard.beats ?? []).find(b => b.start === nearestBeatBoundary) ?? null;
        const prevT = prevBeat?.staging?.transition ?? null;
        const nextT = nextBeat?.staging?.transition ?? null;
        if (prevT && nextT) {
          beatTransition = prevT === nextT ? prevT : `${prevBeat.id}: ${prevT} | ${nextBeat.id}: ${nextT}`;
        } else {
          beatTransition = prevT ?? nextT ?? curBeat?.staging?.transition ?? null;
        }
      } else {
        beatTransition = curBeat?.staging?.transition ?? null;
      }
    }
    relaxedHandoffs.push({
      relationId: r.id,
      child: r.child,
      parent: r.parent,
      maxJump,
      startFrame,
      nearestBeatBoundary,
      distanceToBoundaryFrames,
      nearBeatBoundary,
      beatTransition,
    });
  }
  const offBoundaryRelaxedHandoffs = relaxedHandoffs.filter(x => !x.nearBeatBoundary);

  const globalKnownForReview = (storyboard.analysis?.known ?? [])
    .filter(k => k.scope === 'global')
    .map(k => ({ id: k.id, quote: k.quote }));

  return {
    ok: true,
    identityCoverageOk: true,
    diagnosticScope: 'l1-l2-consistency-only',
    graphPolicy: {
      subjectMerged: true,
      partLevelAlsoReported: true,
      allowOffL1Helpers: true,
      requireInvisibleHelpers: true,
      forbidDeclaredThirdParties: true,
      windowTolerance,
      proximityTolerance,
    },
    coveredEntities: ids.entities.length,
    coveredParts: ids.parts.length,
    partParticipation,
    offstageLingering,
    missingPresence,
    offstageDependencies,
    relaxedHandoffs,
    offBoundaryRelaxedHandoffs,
    globalKnownForReview,
    eventCoverage: {
      totalEvents: l1Events.length,
      consistentCount,
      inconsistentCount,
      managed,
      declaredUnmanaged,
      silentUnmanaged,
      multiSubjectUnmanagedForReview,
      strayRealizes,
      strayUnmanaged,
      conflictingDeclarations,
    },
    afterChecks,
    orphanContacts,
  };
}

// Pure I/O projection L1 -> L2:
// Retains structural identity, unified scale guidance, beat-referenced technique methods ({ id, method }),
// and camera/blocking/transition cues ONLY; strictly strips staging.environment, style.palette,
// medium/lineAndFinish, lookSheet.visualCues, techniques[].effect, copy, viewer, arc, and analysis.
// Note: beats[].events[].source holds read-only provenance IDs pointing back to L1 analysis.known /
// analysis.choices / brief.requirements (not dereferenced inside the L2 projection).
export function projectStoryboardForL2(storyboard) {
  if (!storyboard || typeof storyboard !== 'object') {
    throw storyboardError('C2V_STORYBOARD_INPUT', 'Expected storyboard object for L2 projection');
  }
  const lookSheetProportions = {};
  for (const item of storyboard.style?.lookSheet ?? []) {
    if (typeof item.proportion === 'string' && item.proportion.trim()) {
      lookSheetProportions[item.target] = item.proportion;
    }
  }
  const techMap = new Map((storyboard.style?.techniques ?? []).map(t => [t.id, t]));
  const hasAudio = Boolean(storyboard.audio) || (storyboard.beats ?? []).some(b => Boolean(b.narration));
  return {
    briefHash: storyboard.briefHash,
    concept: storyboard.concept,
    scaleGuidance: {
      figureScale: storyboard.style?.visualGrammar?.figureScale ?? null,
      lookSheetProportions,
    },
    ...(hasAudio ? {
      audioIntent: {
        hasBgm: Boolean(storyboard.audio?.bgm),
        cues: (storyboard.audio?.cues ?? []).map(c => ({
          id: c.id,
          ...(c.event !== undefined ? { event: c.event } : {}),
          ...(c.beat !== undefined ? { beat: c.beat } : {}),
          kind: c.kind,
        })),
        narrations: (storyboard.beats ?? []).filter(b => b.narration).map(b => ({
          id: b.narration.id,
          beatId: b.id,
        })),
      },
    } : {}),
    beats: (storyboard.beats ?? []).map(b => ({
      id: b.id,
      start: b.start,
      end: b.end,
      action: b.action,
      present: [...(b.present ?? [])],
      techniques: (b.techniques ?? []).map(tid => ({
        id: tid,
        method: techMap.get(tid)?.method ?? null,
      })),
      events: (b.events ?? []).map(ev => ({
        id: ev.id,
        participants: [...ev.participants],
        ...(ev.after !== undefined ? { after: Array.isArray(ev.after) ? [...ev.after] : ev.after } : {}),
        source: [...ev.source],
        summary: ev.summary,
      })),
      framing: b.staging?.framing ?? null,
      camera: b.staging?.camera ?? null,
      blocking: b.staging?.blocking ?? null,
      transition: b.staging?.transition ?? null,
    })),
  };
}

// Pure I/O projection L1 -> L3:
// Preserves verbatim brief provenance (known quotes & assets), full art direction (style incl. palette/visualGrammar/lookSheet),
// arc, viewer expectations, and per-beat staging; strips raw analysis audit metadata (missing, choices) and per-beat audit keys.
export function projectStoryboardForL3(storyboard) {
  if (!storyboard || typeof storyboard !== 'object') {
    throw storyboardError('C2V_STORYBOARD_INPUT', 'Expected storyboard object for L3 projection');
  }
  return {
    briefHash: storyboard.briefHash,
    ...(storyboard.engine ? { engine: storyboard.engine } : {}),
    known: (storyboard.analysis?.known ?? []).map(({ id: kId, quote, scope }) => ({
      id: kId,
      quote,
      ...(scope !== undefined ? { scope } : {}),
    })),
    assets: (storyboard.analysis?.assets ?? []).map(({ path, use }) => ({ path, use })),
    viewer: structuredClone(storyboard.viewer),
    concept: storyboard.concept,
    arc: storyboard.arc ?? null,
    style: structuredClone(storyboard.style),
    ...(storyboard.audio ? { audioMood: storyboard.audio.mood } : {}),
    beats: (storyboard.beats ?? []).map(b => ({
      id: b.id,
      start: b.start,
      end: b.end,
      before: b.before,
      focus: b.focus,
      cue: b.cue,
      after: b.after,
      copy: b.copy,
      techniques: [...(b.techniques ?? [])],
      present: [...(b.present ?? [])],
      action: b.action,
      staging: b.staging !== undefined ? structuredClone(b.staging) : null,
      ...(b.narration ? { narration: { id: b.narration.id, text: b.narration.text, speaker: b.narration.speaker ?? 'narrator' } } : {}),
    })),
  };
}

// Request-bound storyboard checker: automatically enforces the strictness flags carried by storyboardRequest().
export function checkStoryboardForRequest(req, storyboard) {
  if (!req || typeof req !== 'object' || !req.input) {
    throw storyboardError('C2V_STORYBOARD_INPUT', 'Expected storyboardRequest packet for checkStoryboardForRequest');
  }
  return checkStoryboard(req.input, storyboard, {
    requireDirectorStaging: Boolean(req.requireDirectorStaging),
    requireAudio: Boolean(req.requireAudio),
  });
}

// Formal L1 -> L2 request constructor: validates storyboard and delivers public brief + L2 projection + L2 instructions.
export function rigPlanRequest(brief, storyboard, options = {}) {
  const opts = options ?? {};
  checkStoryboard(brief, storyboard, opts);
  const input = publicAuthorBrief(brief);
  const instructions = readFileSync(new URL('./prompt.md', import.meta.url), 'utf8');
  return {
    input,
    briefHash: storyboard.briefHash,
    storyboardForL2: projectStoryboardForL2(storyboard),
    ...(opts.audioManifest ? {
      audioManifestSummary: {
        fps: opts.audioManifest.fps,
        frames: opts.audioManifest.frames,
        narrationSchedule: opts.audioManifest.narrationSchedule,
        audioAnchors: expectedAudioAnchorEvents(opts.audioManifest),
      },
    } : {}),
    instructions,
  };
}

// Formal L1+L2 -> L3 request constructor: validates storyboard, compiles rigPlan if needed, enforces L1->L2 clock & identity
// coverage via auditRigAgainstStoryboard, and delivers public brief + L3 projection + rigSummary + L3 instructions.
export function sceneRequest(brief, storyboard, rigPlan, compiled = null, options = {}) {
  const opts = options ?? {};
  checkStoryboard(brief, storyboard, opts);
  if (!rigPlan || typeof rigPlan !== 'object') {
    throw storyboardError('C2V_STORYBOARD_INPUT', 'Expected rigPlan object for sceneRequest');
  }
  const resolvedCompiled = compiled ?? compileRig(rigPlan);
  auditRigAgainstStoryboard(storyboard, rigPlan, resolvedCompiled);
  const input = publicAuthorBrief(brief);
  const rigSummary = summarizeRigForWriter(rigPlan, resolvedCompiled);
  const engine = resolveEngine(opts.engine ?? storyboard.engine ?? DEFAULT_ENGINE);
  const adapter = getEngineAdapter(engine);
  const instructions = readFileSync(adapter.writerPromptPath, 'utf8');
  return {
    input,
    briefHash: storyboard.briefHash,
    ...(engine !== DEFAULT_ENGINE ? { engine } : {}),
    storyboardForL3: projectStoryboardForL3(storyboard),
    rigSummary,
    ...(opts.compiledAudio ? { audioSummary: opts.compiledAudio.summary } : {}),
    instructions,
  };
}
