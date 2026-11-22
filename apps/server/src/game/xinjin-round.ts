import { isDeepStrictEqual } from 'node:util';
import { XINJIN_INDEPENDENT_VERSION, xinjinRedGate } from '@dss/rules';
import { requireCondition } from '../errors.js';
import type { EnginePlayer, EngineResult, RoundContext, RoundInput } from '../engines.js';
import { amount } from '../money.js';
import { baseTimesRatio, roundTransfers } from '../transfers.js';
import { assertCardState, dealCards, moveCards, orderCards, projectCardState, type CardState } from './cards.js';
import { openClaims, projectClaims, resolveClaims, submitClaim, type ClaimWindow, type ClaimOffer } from './claims.js';
import { ordinaryMeldCandidates, ordinaryRank } from './ordinary-melds.js';
import { declaredWaitMatches, sameDeclaredWaits } from './declared-waits.js';
import { createXinjinCardState, xinjinPackSpecification } from './xinjin-pack.js';
import { evaluateXinjinWin, isXinjinV2, xinjinScoreUnits, type XinjinHand, type XinjinWin, type XinjinWinContext } from './xinjin-win.js';

type Win = Extract<XinjinWin, { status: 'winning' }>;
type Meld = { kind: 'chi' | 'peng' | 'gang' | 'ba' | 'tou'; cardIds: string[] };
/**
 * declarePending：庄家起手点了「报」但还不能胡，这手出牌只能打留得住叫的牌，打出去那张算报叫。
 * touPassed：v2 提示了偷、巴没偷就摸牌或出牌的点数，摸到鬼才再提示（DEC-20261103-偷牌顺序）；发布前的老局没有。
 */
interface Player extends EnginePlayer { melds: Meld[]; declaredWaits: number[] | null; declaredBonusIds: string[] | null; declarePending?: true; touPassed?: number[] }
type Source = { kind: XinjinWinContext['source']; userId: string; cardId: string | null };
/** bao / buBao：v2 起手报叫窗口里的「报」「不报」（DEC-20261102-起手报叫）；guo：起手偷牌轮到自己点「过」（DEC-20261108-起手依次偷）。 */
type Move = { type: 'begin' | 'draw' | 'hu' | 'bao' | 'buBao' | 'guo' } | { type: 'discard' | 'declare'; cardId: string }
  | { type: 'tou' | 'gang' | 'peng' | 'chi'; cardIds: string[] } | { type: 'ba'; cardId: string; meldIndex: number };
export type XinjinAction = (Move | { type: 'respond'; choiceId: string | null }) & { decisionId: string };
interface Outcome { reason: 'hu' | 'draw'; winners: { userId: string; win: Win }[];
  payments: ReturnType<typeof roundTransfers>; nextRoundContext: RoundContext;
  /** 胡的那张和来源（小结算标胡牌、分点炮还是自摸），发布前的老局没有。 */
  sourceCardId?: string | null; sourceKind?: Source['kind'] | null; sourceUserId?: string | null;
  /** 流局查叫时有叫的人和他能胡的最大番（DEC-20261122-流局查叫）；没人有叫、胡了的局、发布前的老局没有。 */
  called?: { userId: string; fan: number }[] }
export interface XinjinRound {
  version: typeof XINJIN_INDEPENDENT_VERSION; number: number; rules: Record<string, unknown>;
  players: Player[]; cards: CardState; dealerId: string; dealerRun: number; activeId: string;
  phase: 'opening' | 'touing' | 'declaring' | 'discard' | 'draw' | 'response' | 'finished'; serial: number;
  source: Source | null; claims: ClaimWindow | null; outcome: Outcome | null;
  /** 起手报叫窗口里还没选「报」「不报」的人；窗口关了是 null，发布前的老局没有。 */
  openingDeclare?: { pending: string[] } | null;
  /** v2 起手偷牌：从庄家起还没轮完的人，第一个是正在偷的；轮完是 null，发布前的老局没有（DEC-20261108-起手依次偷）。 */
  openingTou?: { pending: string[] } | null;
  /** 打出、翻出没人要的牌，按打出、翻出的人记顺序：原版每家的出牌区（DEC-20261108-出牌翻牌都看得见）；发布前的老局没有。 */
  folds?: Record<string, string[]>;
}
export interface XinjinEvent { type: string; [key: string]: unknown }
const isSpecial = (code: number) => [1001, 1002, 1003].includes(code);
export function assertXinjinOptionsSupported(rules: Readonly<Record<string, unknown>>): void {
  requireCondition(rules.baoJiao === 0 || rules.baoJiao === 1, 'INVALID_XINJIN_OPTION',
    'Xinjin baoJiao must be frozen as numeric 0 or 1.', 409);
}
const handZone = (id: string) => `hand:${id}`;
const meldZone = (id: string) => `melds:${id}`;
const bonusZone = (id: string) => `bonus:${id}`;
const decision = (state: XinjinRound) => `xj:${state.number}:${state.serial}`;
const player = (state: XinjinRound, id: string) => {
  const found = state.players.find(item => item.userId === id);
  requireCondition(found, 'NOT_ROOM_MEMBER', 'Only round members can act or view.', 403);
  return found;
};
const ids = (state: XinjinRound, zone: string) => state.cards.zones.find(item => item.id === zone)!.cards;
const physical = (state: XinjinRound, id: string) => state.cards.pack.find(card => card.id === id)!;
const cards = (state: XinjinRound, zone: string) => ids(state, zone).map(id => physical(state, id));
const fullSize = (state: XinjinRound, id: string) => 8 - 2 * player(state, id).melds.length;
function normalizeDeclarations(state: XinjinRound): void {
  for (const current of state.players as (Player & { declaredWaits?: number[] | null; declaredBonusIds?: string[] | null })[]) {
    if (current.declaredWaits === undefined && current.declaredBonusIds === undefined) {
      current.declaredWaits = null;
      current.declaredBonusIds = null;
    }
  }
}
function cycle(state: XinjinRound, after: string) {
  const at = state.players.findIndex(item => item.userId === after);
  return [...state.players.slice(at + 1), ...state.players.slice(0, at + 1)].map(item => item.userId);
}
function hand(state: XinjinRound, id: string, incoming?: string): XinjinHand {
  return { concealed: [...cards(state, handZone(id)), ...(incoming ? [physical(state, incoming)] : [])],
    melds: player(state, id).melds.map(meld => ({ kind: meld.kind, cards: meld.cardIds.map(cardId => physical(state, cardId)) })),
    bonus: cards(state, bonusZone(id)) };
}
function facts(state: XinjinRound, id: string, source: Source): XinjinWinContext {
  return { winnerSeat: player(state, id).seat, dealerSeat: player(state, state.dealerId).seat, source: source.kind,
    sourceSeat: source.kind === 'original-hand' ? null : player(state, source.userId).seat,
    incomingCardId: source.cardId, discardCount: Number(state.rules.__discards ?? 0) };
}
function winning(state: XinjinRound, id: string, source: Source, external: boolean): Win | null {
  const current = hand(state, id, external ? source.cardId! : undefined);
  if (current.concealed.length !== fullSize(state, id)) return null;
  const declared = player(state, id).declaredWaits ?? null;
  // 庄家起手报叫：起手这手已经能胡，报了照样天胡，不按叫的牌核对。
  if (declared !== null && source.kind !== 'original-hand' && !declaredWaitMatches(declared, source.cardId === null ? null : physical(state, source.cardId).code)) return null;
  const result = evaluateXinjinWin(current, { ...facts(state, id, source), baoJiao: declared !== null }, state.rules);
  return result.status === 'winning' ? result : null;
}
/** 少一张的手（打出 discardId 之后，或已经打完）还差哪几张能胡：牌面、番数、自己看不到的还剩几张。 */
function waitDetails(state: XinjinRound, id: string, discardId: string | null, bonusIds: readonly string[] = ids(state, bonusZone(id))) {
  const current = hand(state, id);
  if (discardId !== null) {
    if (current.concealed.length !== fullSize(state, id) || !current.concealed.some(card => card.id === discardId)) return null;
    current.concealed = current.concealed.filter(card => card.id !== discardId);
  } else if (current.concealed.length !== fullSize(state, id) - 1) return null;
  current.bonus = bonusIds.map(cardId => physical(state, cardId));
  const known = [...current.concealed, ...current.melds.flatMap(meld => meld.cards), ...current.bonus];
  const nextId = cycle(state, id)[0]!;
  const waits: { code: number; fan: number; left: number; exempt: boolean }[] = [];
  for (const entry of xinjinPackSpecification(state.rules.wangNum as number)) {
    const held = known.filter(card => card.code === entry.code).length;
    if (isSpecial(entry.code) || held >= entry.count || waits.some(wait => wait.code === entry.code)) continue;
    let cardId = 'xj-wait-' + entry.code;
    while (known.some(card => card.id === cardId)) cardId += '_';
    const result = evaluateXinjinWin({ ...current, concealed: [...current.concealed, { id: cardId, code: entry.code }] },
      { winnerSeat: player(state, id).seat, dealerSeat: player(state, state.dealerId).seat, source: 'flip',
        sourceSeat: player(state, nextId).seat, incomingCardId: cardId, discardCount: Number(state.rules.__discards ?? 0),
        baoJiao: (player(state, id).declaredWaits ?? null) !== null },
      { ...state.rules, __baoJiao: false });
    // exempt：全黑、黑五十、暗四对、大吊车，不看红点门槛的胡。
    if (result.status === 'winning') waits.push({ code: entry.code, fan: result.cappedFan, left: entry.count - held,
      exempt: result.structure === 'four-pairs' || result.items.some(item => ['quanHei', 'hei50', 'jinGouDiao'].includes(item.pattern)) });
  }
  return waits.length ? waits : null;
}
function declarationFaces(state: XinjinRound, id: string, discardId: string, bonusIds: readonly string[] = ids(state, bonusZone(id))): number[] | null {
  return waitDetails(state, id, discardId, bonusIds)?.map(wait => wait.code) ?? null;
}
/**
 * 能不能报叫：v2 打掉这张后手里加摆出的红点要先够门槛（4 人 20，3 人、2 人 25），
 * 不够时只有全黑、黑五十、暗四对的叫能报（DEC-20261102-报叫要够红点）。
 */
function canDeclare(state: XinjinRound, id: string, discardId: string | null, bonusIds: readonly string[]): boolean {
  const waits = waitDetails(state, id, discardId, bonusIds);
  if (!waits) return false;
  if (!isXinjinV2(state.rules) || waits.some(wait => wait.exempt)) return true;
  const kept = [...cards(state, handZone(id)).filter(card => card.id !== discardId),
    ...player(state, id).melds.flatMap(meld => meld.cardIds.map(cardId => physical(state, cardId)))];
  const red = kept.filter(card => !isSpecial(card.code) && [1, 3].includes(Math.floor(card.code / 100)))
    .reduce((sum, card) => sum + (ordinaryRank(card.code) >= 11 ? 1 : ordinaryRank(card.code)), 0);
  return red >= xinjinRedGate(state.rules.playerNum);
}
/**
 * 起手报叫（DEC-20261102-起手报叫）：发完牌、亮王补牌后，闲家 7 张已经听牌（红点要求同报叫），
 * 庄家起手就能胡、或者打掉某张就能报叫（DEC-20261102-庄家起手报叫），都能「报」。
 */
function canDeclareOpening(state: XinjinRound, id: string): boolean {
  const bonusIds = ids(state, bonusZone(id));
  if (id === state.dealerId) return winning(state, id, state.source!, false) !== null ||
    ids(state, handZone(id)).some(cardId => !isSpecial(physical(state, cardId).code) && canDeclare(state, id, cardId, bonusIds));
  return canDeclare(state, id, null, bonusIds);
}
function stage(state: XinjinRound, phase: XinjinRound['phase'], activeId: string, source: Source | null = null) {
  state.phase = phase; state.activeId = activeId; state.source = source; state.claims = null; state.serial++;
}
function move(state: XinjinRound, from: string, to: string, selected: string[]) {
  state.cards = moveCards(state.cards, from, to, selected);
}
function continuation(state: XinjinRound, dealerId: string): RoundContext {
  return { version: state.version, completedRound: state.number, nextDealerId: dealerId,
    dealerRun: dealerId === state.dealerId ? state.dealerRun + 1 : 1 };
}
function paymentsFor(state: XinjinRound, winners: Outcome['winners']) {
  const members = state.players.map(item => item.userId);
  const v2 = isXinjinV2(state.rules);
  const transfers = winners.flatMap((winner, winnerIndex) => {
    const payers = state.source?.kind === 'discard'
      ? [state.source.userId] : members.filter(id => id !== winner.userId);
    // v2 点炮（含接地）放牌人一人包三家：份数 ×（人数 − 1）；翻牌、自摸其他人各付一份。
    const shares = v2 && state.source?.kind === 'discard' ? BigInt(members.length - 1) : 1n;
    // v2 报叫了没胡、被别人胡了（截胡）多 3 番：点炮时点炮的人付，不管他报没报（DEC-20261103-截胡点炮付）；
    // 翻牌、自摸时报叫那家自己那份多 3 番，别人不变。多的 3 番和胡的番加在一起再封顶、再按翻法算（DEC-20261108-翻法封顶每桌选）。
    const declared = (userId: string) => userId !== winner.userId && (player(state, userId).declaredWaits ?? null) !== null;
    const extraFan = (payerId: string) => !v2 ? 0 : state.source?.kind === 'discard'
      ? members.some(declared) ? 3 : 0 : declared(payerId) ? 3 : 0;
    const units = (payerId: string) => !v2 ? BigInt(winner.win.scoreUnits)
      : xinjinScoreUnits((winner.win as { totalFan: number }).totalFan + extraFan(payerId), state.rules);
    return payers.filter(id => id !== winner.userId).map((payerId, payIndex) => ({
      id: `xinjin:${winnerIndex}:${payIndex}`, payerId, payeeId: winner.userId,
      ...baseTimesRatio(state.rules.baseBeans as string, units(payerId) * shares),
    }));
  });
  return roundTransfers(transfers, members);
}
/**
 * v2 流局查叫（DEC-20261122-流局查叫）：牌翻完没人胡，有叫（再来一张就能胡，门槛、颜色照胡牌算）的人，
 * 没叫的人每人付他一份，份数按他能胡的最大番（查大叫）；都有叫或都没叫就不赔。
 */
function chaJiao(state: XinjinRound): NonNullable<Outcome['called']> {
  if (!isXinjinV2(state.rules)) return [];
  return state.players.flatMap(item => {
    const waits = waitDetails(state, item.userId, null);
    return waits ? [{ userId: item.userId, fan: Math.max(...waits.map(wait => wait.fan)) }] : [];
  });
}
function chaJiaoPayments(state: XinjinRound, called: NonNullable<Outcome['called']>) {
  const members = state.players.map(item => item.userId);
  const transfers = called.flatMap((payee, payeeIndex) => members.filter(id => !called.some(item => item.userId === id))
    .map((payerId, payIndex) => ({ id: `xinjin-chajiao:${payeeIndex}:${payIndex}`, payerId, payeeId: payee.userId,
      ...baseTimesRatio(state.rules.baseBeans as string, xinjinScoreUnits(payee.fan, state.rules)) })));
  return roundTransfers(transfers, members);
}
function finish(state: XinjinRound, reason: Outcome['reason'], winners: Outcome['winners'], events: XinjinEvent[]) {
  const called = reason === 'draw' ? chaJiao(state) : [];
  const payments = winners.length ? paymentsFor(state, winners) : called.length ? chaJiaoPayments(state, called)
    : roundTransfers([], state.players.map(item => item.userId));
  const dealerId = reason === 'hu' ? winners[0]!.userId : state.dealerId;
  state.outcome = { reason, winners, payments, ...(called.length ? { called } : {}), nextRoundContext: continuation(state, dealerId),
    sourceCardId: reason === 'hu' ? state.source?.cardId ?? null : null, sourceKind: reason === 'hu' ? state.source?.kind ?? null : null,
    sourceUserId: reason === 'hu' ? state.source?.userId ?? null : null };
  stage(state, 'finished', state.activeId);
  events.push({ type: 'round-ended', reason, winnerIds: reason === 'hu' ? winners.map(winner => winner.userId) : [],
    postings: payments.postings });
}
function drawEnd(state: XinjinRound, events: XinjinEvent[]) { finish(state, 'draw', [], events); }
/** v2 鬼要自己点偷（DEC-20261108-起手依次偷）；报了叫的人手牌锁住，摸到鬼照旧自动偷、补牌。 */
/** v2 鬼自己点偷（DEC-20261108-起手依次偷）；开七当王的桌（v2 不开，只有测试会配）照旧自动亮。 */
const manualTou = (rules: Readonly<Record<string, unknown>>) => isXinjinV2(rules) && rules.qiToWang !== 1;
/** 报了叫锁牌的人照旧自动亮鬼、补牌。 */
const autoBonus = (state: XinjinRound, id: string) => !manualTou(state.rules) || (player(state, id).declaredWaits ?? null) !== null;
function replenish(state: XinjinRound, id: string, target: number, events: XinjinEvent[]): string | null {
  let last: string | null = null;
  for (;;) {
    const stolen = !autoBonus(state, id) ? [] : cards(state, handZone(id)).filter(card => isSpecial(card.code) ||
      state.rules.qiToWang === 1 && ordinaryRank(card.code) === 7);
    for (const card of stolen) {
      move(state, handZone(id), bonusZone(id), [card.id]);
      events.push({ type: 'bonus', userId: id, card });
    }
    if (stolen.length) delete player(state, id).touPassed;
    if (ids(state, handZone(id)).length >= target) return last;
    const next = ids(state, 'deck')[0];
    if (!next) { drawEnd(state, events); return null; }
    move(state, 'deck', handZone(id), [next]);
    last = next;
    // 新摸进一张鬼：点过的偷重新提示。
    if (isSpecial(physical(state, next).code) && !autoBonus(state, id)) delete player(state, id).touPassed;
    events.push({ type: 'replacement', userId: id, card: physical(state, next), remaining: ids(state, 'deck').length });
  }
}
/** 鬼在 touPassed 里记成 0；点过的「杠」（手里四张）记成点数 + 100，和点过的「偷」分开（DEC-20261112-四张直接杠）。 */
const GHOST_RANK = 0, GANG_PASSED = 100;
function ownMelds(state: XinjinRound, id: string): Move[] {
  const current = player(state, id), handCards = cards(state, handZone(id));
  if ((current.declaredWaits ?? null) !== null || current.declarePending) return [];
  const v2 = isXinjinV2(state.rules), passed = current.touPassed ?? [];
  // v2 手里的鬼自己点偷，几张一起偷（DEC-20261108-起手依次偷）；点过了也是每轮自己出牌前都能再偷（DEC-20261112-鬼每轮能偷），
  // 翻牌前点过的不再提示（免得每次翻牌都停 15 秒）；鬼不能打出去，手里只剩鬼时一直提示偷。
  const ghosts = handCards.filter(card => isSpecial(card.code));
  const onlyGhosts = ghosts.length === handCards.length;
  const ghostTou: Move[] = v2 && ghosts.length && (!passed.includes(GHOST_RANK) || onlyGhosts || state.phase === 'discard')
    ? [{ type: 'tou', cardIds: ghosts.map(card => card.id) }] : [];
  const currentCards = handCards.filter(card => !isSpecial(card.code));
  // v2 巴杠：已经碰或偷出的三张，手里摸到第四张可以补上去。
  const ba: Move[] = !v2 ? [] : current.melds.flatMap((meld, meldIndex) => {
    if (meld.kind !== 'peng' && meld.kind !== 'tou') return [];
    const rank = ordinaryRank(physical(state, meld.cardIds[0]!).code);
    if (passed.includes(rank)) return [];
    return currentCards.filter(card => !isSpecial(card.code) && ordinaryRank(card.code) === rank)
      .map(card => ({ type: 'ba' as const, cardId: card.id, meldIndex }));
  });
  if (current.melds.length >= 3) return [...ghostTou, ...ba];
  // v2 手里凑成四张一样的直接提示「杠」，不再先偷三张（DEC-20261112-四张直接杠，改 DEC-20261103-偷牌顺序）；
  // 三张提示「偷」。点过的点数要摸到鬼才再提示；点过三张的偷、后来凑成四张照样提示杠。
  const rankOf = (meld: { cardIds: readonly string[] }) => ordinaryRank(physical(state, meld.cardIds[0]!).code);
  const melds = ordinaryMeldCandidates(currentCards, ['peng', 'gang']);
  const fours = new Set(melds.filter(meld => meld.kind === 'gang').map(rankOf));
  return [...ghostTou, ...melds.filter(meld => meld.kind === 'gang'
    ? !passed.includes(rankOf(meld) + (v2 ? GANG_PASSED : 0)) : !passed.includes(rankOf(meld)) && !(v2 && fours.has(rankOf(meld)))).map(meld => ({
      type: meld.kind === 'peng' ? 'tou' as const : 'gang' as const, cardIds: [...meld.cardIds],
    })), ...ba];
}
function offers(state: XinjinRound, source: Source): ClaimOffer[] {
  const result: ClaimOffer[] = [];
  const incoming = physical(state, source.cardId!);
  const add = (userId: string, action: Move, priority: number) => result.push({
    id: `${decision(state)}:${result.length}`, userId, action, priority, simultaneous: action.type === 'hu' && !isXinjinV2(state.rules),
  });
  const nextSeat = cycle(state, source.userId)[0]!;
  for (const id of cycle(state, source.userId)) {
    if (source.kind === 'discard' && id === source.userId) continue;
    if (winning(state, id, source, true)) add(id, { type: 'hu' }, 100);
    if ((player(state, id).declaredWaits ?? null) !== null) continue;
    // v2 自己翻出第四张，已经偷出、碰出的那三张能补上去杠（巴）；别人打出、翻出的不行（DEC-20261122-翻到第四张能杠）。
    if (isXinjinV2(state.rules) && source.kind === 'flip' && id === source.userId) {
      for (const [meldIndex, meld] of player(state, id).melds.entries()) {
        if ((meld.kind === 'peng' || meld.kind === 'tou') && ordinaryRank(physical(state, meld.cardIds[0]!).code) === ordinaryRank(incoming.code))
          add(id, { type: 'ba', cardId: incoming.id, meldIndex }, 30);
      }
    }
    if (player(state, id).melds.length >= 3) continue;
    for (const meld of ordinaryMeldCandidates([...cards(state, handZone(id)).filter(card => !isSpecial(card.code)), incoming], ['chi', 'peng', 'gang'])) {
      if (!meld.cardIds.includes(incoming.id)) continue;
      if (meld.kind === 'chi' && id !== nextSeat && !(state.rules.ziChi === 1 && source.kind === 'flip' && id === source.userId)) continue;
      add(id, { type: meld.kind, cardIds: [...meld.cardIds] }, meld.kind === 'gang' ? 30 : meld.kind === 'peng' ? 20 : 10);
    }
  }
  return result;
}
/** 没人要的牌进打出、翻出那家的出牌区，四家都看得见（DEC-20261108-出牌翻牌都看得见）。 */
function fold(state: XinjinRound, source: Source, events: XinjinEvent[]) {
  move(state, 'table', 'discards', [source.cardId!]);
  state.folds = { ...state.folds, [source.userId]: [...state.folds?.[source.userId] ?? [], source.cardId!] };
  events.push({ type: 'fold', userId: source.userId, card: physical(state, source.cardId!) });
}
function openResponse(state: XinjinRound, source: Source, events: XinjinEvent[]) {
  stage(state, 'response', source.userId, source);
  // v2 一张牌只让一家胡：从放牌人下家依次找；翻出来的牌从翻牌人自己算起。
  const order = cycle(state, source.userId);
  const tieOrder = isXinjinV2(state.rules) && source.kind === 'flip' ? [source.userId, ...order.slice(0, -1)] : order;
  state.claims = openClaims(decision(state), tieOrder, offers(state, source));
  if (!state.claims.offers.length) {
    fold(state, source, events);
    stage(state, 'draw', cycle(state, source.userId)[0]!);
  } else events.push({ type: 'response-opened', decisionId: decision(state), sourceId: source.userId });
}
function performMeld(state: XinjinRound, id: string, action: Move, external: boolean, events: XinjinEvent[]) {
  const current = player(state, id);
  const resume = external ? 'discard' as const : state.phase as 'draw' | 'discard' | 'touing';
  const incomingId = external ? state.source!.cardId! : null;
  let changed = current.melds.length;
  if (action.type === 'tou' && 'cardIds' in action && action.cardIds.every(cardId => isSpecial(physical(state, cardId).code))) {
    // 偷鬼：从手里放到鬼牌区，每张补一张（DEC-20261108-起手依次偷）。
    for (const cardId of action.cardIds) {
      move(state, handZone(id), bonusZone(id), [cardId]);
      events.push({ type: 'bonus', userId: id, card: physical(state, cardId), fromHand: true });
    }
    afterOwnMeld(state, id, resume, events);
    return;
  }
  if (action.type === 'ba') {
    changed = action.meldIndex;
    const meld = current.melds[action.meldIndex]!;
    meld.kind = 'ba'; meld.cardIds.push(action.cardId);
    move(state, action.cardId === incomingId ? 'table' : handZone(id), meldZone(id), [action.cardId]);
  } else {
    requireCondition(['chi', 'peng', 'tou', 'gang'].includes(action.type) && 'cardIds' in action,
      'INVALID_ACTION', 'Expected a server-offered meld.', 409);
    const selected = action.cardIds;
    current.melds.push({ kind: action.type as Meld['kind'], cardIds: [...action.cardIds] });
    if (incomingId) move(state, 'table', meldZone(id), [incomingId]);
    const fromHand = selected.filter(cardId => cardId !== incomingId);
    if (fromHand.length) move(state, handZone(id), meldZone(id), fromHand);
  }
  const meld = current.melds[Math.min(changed, current.melds.length - 1)]!;
  events.push({ type: 'meld', userId: id, kind: action.type, cards: meld.cardIds.map(cardId => physical(state, cardId)),
    ...(action.type === 'ba' ? { meldIndex: changed, addedCardId: action.cardId } : {}) });
  afterOwnMeld(state, id, resume, events);
}
/** 偷、巴、杠之后补牌，接着原来那一步；起手偷牌时偷完还有能偷的就接着偷，没有就轮下一家。 */
function afterOwnMeld(state: XinjinRound, id: string, resume: 'draw' | 'discard' | 'touing', events: XinjinEvent[]) {
  const holdsTurn = resume === 'discard' || resume === 'touing' && id === state.dealerId;
  const replacement = replenish(state, id, fullSize(state, id) - (holdsTurn ? 0 : 1), events);
  if (state.phase === 'finished') return;
  if (resume === 'touing') {
    if (ownMelds(state, id).length) stage(state, 'touing', id, state.source);
    else { state.openingTou = { pending: state.openingTou!.pending.slice(1) }; advanceOpening(state); }
    return;
  }
  stage(state, resume, id, replacement && resume === 'discard' ? { kind: 'replacement', userId: id, cardId: replacement } : null);
}
/**
 * v2 起手：从庄家起一家一家偷（鬼、三张、四张都自己点，DEC-20261108-起手依次偷），没有能偷的直接跳过；
 * 轮完再一起弹「报」「过」，最后庄家出牌。
 */
function advanceOpening(state: XinjinRound) {
  const source: Source = { kind: 'original-hand', userId: state.dealerId, cardId: null };
  let pending = state.openingTou?.pending ?? [];
  while (pending.length && !ownMelds(state, pending[0]!).length) pending = pending.slice(1);
  if (pending.length) { state.openingTou = { pending }; stage(state, 'touing', pending[0]!, source); return; }
  state.openingTou = null;
  stage(state, 'discard', state.dealerId, source);
  const declaring = state.rules.baoJiao === 1 ? state.players.map(item => item.userId).filter(userId => canDeclareOpening(state, userId)) : [];
  if (declaring.length) { state.phase = 'declaring'; state.openingDeclare = { pending: declaring }; }
}
/** firstDealerId：第一局的庄家，v2 由引擎随机挑；不给就是房主。 */
export function createXinjinRound(input: RoundInput, orderedCardIds: readonly string[], firstDealerId = input.ownerUserId): XinjinRound {
  const players = [...input.players].sort((a, b) => a.seat - b.seat);
  requireCondition(players.length >= 2 && players.length <= 4 && players.length === input.rules.playerNum &&
    new Set(players.map(item => item.userId)).size === players.length &&
    players.every((item, index) => item.seat === index + 1) && players.some(item => item.userId === input.ownerUserId) &&
    Number.isSafeInteger(input.number) && input.number >= 1 && [4, 8, 12].includes(input.rules.gameNum as number) &&
    typeof input.rules.baseBeans === 'string' && amount(input.rules.baseBeans).gt(0),
  'INVALID_ROUND_INPUT', 'Explicit players, options and a positive base are required.', 500);
  assertXinjinOptionsSupported(input.rules);
  requireCondition(players.some(item => item.userId === firstDealerId), 'INVALID_ROUND_INPUT', 'The first dealer must be seated.', 500);
  let dealerId = firstDealerId, dealerRun = 1;
  if (input.number > 1) {
    const prior = input.previousRoundContext;
    requireCondition(prior?.version === XINJIN_INDEPENDENT_VERSION && prior.completedRound === input.number - 1 &&
      typeof prior.nextDealerId === 'string' && players.some(item => item.userId === prior.nextDealerId),
    'ROUND_CONTEXT_REQUIRED', 'A later round cannot guess the historical dealer.', 409);
    dealerId = prior.nextDealerId as string; dealerRun = prior.dealerRun as number;
  } else requireCondition(input.previousRoundContext === undefined, 'INVALID_ROUND_INPUT', 'First rounds have no previous context.', 500);
  let cardState = createXinjinCardState('4:0', input.rules, 'deck', [
    { id: 'deck', visibility: 'hidden' }, { id: 'table', visibility: 'public' }, { id: 'discards', visibility: 'public' },
    ...players.flatMap(item => [{ id: handZone(item.userId), visibility: 'private' as const, ownerId: item.userId },
      { id: meldZone(item.userId), visibility: 'public' as const, ownerId: item.userId },
      { id: bonusZone(item.userId), visibility: 'public' as const, ownerId: item.userId }]),
  ]);
  cardState = orderCards(cardState, 'deck', orderedCardIds);
  const dealerAt = players.findIndex(item => item.userId === dealerId);
  const sequence = [...players.slice(dealerAt), ...players.slice(0, dealerAt)].map(item => handZone(item.userId));
  cardState = dealCards(cardState, 'deck', [...Array.from({ length: 7 }, () => sequence).flat(), handZone(dealerId)]);
  const state: XinjinRound = { version: XINJIN_INDEPENDENT_VERSION, number: input.number, rules: structuredClone(input.rules),
    players: players.map(item => ({ ...item, melds: [], declaredWaits: null, declaredBonusIds: null })), cards: cardState, dealerId, dealerRun, activeId: dealerId,
    phase: 'opening', serial: 0, source: { kind: 'original-hand', userId: dealerId, cardId: null }, claims: null, outcome: null };
  assertXinjinRound(state);
  return state;
}
export function xinjinLegalActions(state: XinjinRound, id: string): XinjinAction[] {
  player(state, id);
  if (state.phase === 'finished') return [];
  if (state.phase === 'response') {
    const view = projectClaims(state.claims!, id);
    return view.options.length ? [...view.options.map(option => ({ type: 'respond' as const, choiceId: option.id, decisionId: view.id })),
      { type: 'respond', choiceId: null, decisionId: view.id }] : [];
  }
  if (state.phase === 'declaring') return state.openingDeclare?.pending.includes(id)
    ? [{ type: 'bao' as const, decisionId: decision(state) }, { type: 'buBao' as const, decisionId: decision(state) }] : [];
  if (state.activeId !== id) return [];
  const choices: Move[] = [];
  if (state.phase === 'touing') return [...ownMelds(state, id), { type: 'guo' as const }].map(action => ({ ...action, decisionId: decision(state) }));
  if (state.source && winning(state, id, state.source, false)) choices.push({ type: 'hu' });
  if (state.phase === 'opening') choices.push({ type: 'begin' });
  else {
    choices.push(...ownMelds(state, id));
    if (state.phase === 'draw') choices.push({ type: 'draw' });
    else for (const cardId of ids(state, handZone(id))) {
      const current = player(state, id);
      // v2 鬼不能打，只能偷。
      if (isXinjinV2(state.rules) && isSpecial(physical(state, cardId).code)) continue;
      const waits = declarationFaces(state, id, cardId, current.declaredBonusIds ?? ids(state, bonusZone(id)));
      const declared = current.declaredWaits ?? null;
      // 庄家起手已经点了「报」：只能打留得住叫的牌，打出去就是报叫，不另弹「报」。
      if (current.declarePending) { if (waits && canDeclare(state, id, cardId, ids(state, bonusZone(id)))) choices.push({ type: 'discard', cardId }); continue; }
      if (declared === null || sameDeclaredWaits(declared, waits)) choices.push({ type: 'discard', cardId });
      // v2 只能起手报叫，打牌中途有叫也不能报（DEC-20261108-只能起手报）；老桌照旧。
      if (!isXinjinV2(state.rules) && state.rules.baoJiao === 1 && declared === null && waits && canDeclare(state, id, cardId, ids(state, bonusZone(id))))
        choices.push({ type: 'declare', cardId });
    }
  }
  return choices.map(action => ({ ...action, decisionId: decision(state) }));
}
export function applyXinjinAction(previous: XinjinRound, id: string, action: unknown): EngineResult {
  assertXinjinRound(previous);
  requireCondition(action != null && typeof action === 'object' && 'decisionId' in action &&
    action.decisionId === decision(previous), 'STALE_CLAIM_WINDOW', 'The action belongs to a closed decision.', 409);
  requireCondition(xinjinLegalActions(previous, id).some(candidate => isDeepStrictEqual(candidate, action)),
    'INVALID_ACTION', 'Choose an action offered by the server.', 409);
  const typed = action as XinjinAction, state = structuredClone(previous), events: XinjinEvent[] = [];
  normalizeDeclarations(state);
  // v2 提示了偷、巴却去摸牌、出牌，算点过：这些点数摸到鬼才再提示，新凑成的照常马上提示。
  if (isXinjinV2(state.rules) && ['draw', 'discard', 'declare', 'guo'].includes(typed.type)) {
    const ranks = ownMelds(state, id).flatMap(item => item.type === 'tou' || item.type === 'gang' ? [{ cardId: item.cardIds[0]!, gang: item.type === 'gang' }]
      : item.type === 'ba' ? [{ cardId: item.cardId, gang: false }] : [])
      .map(({ cardId, gang }) => isSpecial(physical(state, cardId).code) ? GHOST_RANK : ordinaryRank(physical(state, cardId).code) + (gang ? GANG_PASSED : 0));
    if (ranks.length) player(state, id).touPassed = [...new Set([...player(state, id).touPassed ?? [], ...ranks])].sort((a, b) => a - b);
  }
  if (typed.type === 'respond') {
    state.claims = submitClaim(state.claims!, typed.decisionId, id, typed.choiceId);
    const chosen = resolveClaims(state.claims);
    if (chosen) {
      if (!chosen.length) {
        const source = state.source!;
        fold(state, source, events);
        stage(state, 'draw', cycle(state, source.userId)[0]!);
      } else if ((chosen[0]!.action as Move).type === 'hu') finish(state, 'hu',
        chosen.map(choice => ({ userId: choice.userId, win: winning(state, choice.userId, state.source!, true)! })), events);
      else performMeld(state, chosen[0]!.userId, chosen[0]!.action as Move, true, events);
    }
  } else if (typed.type === 'hu') finish(state, 'hu', [{ userId: id, win: winning(state, id, state.source!, false)! }], events);
  else if (typed.type === 'begin' && manualTou(state.rules)) {
    // v2 发完牌不自动亮鬼补牌：从庄家起依次自己偷（DEC-20261108-起手依次偷）。
    state.openingTou = { pending: [state.dealerId, ...cycle(state, state.dealerId).slice(0, -1)] };
    advanceOpening(state);
  } else if (typed.type === 'guo') {
    state.openingTou = { pending: state.openingTou!.pending.slice(1) };
    advanceOpening(state);
  } else if (typed.type === 'begin') {
    let replacement: string | null = null;
    for (const currentId of [state.dealerId, ...cycle(state, state.dealerId).slice(0, -1)]) {
      const last = replenish(state, currentId, currentId === state.dealerId ? 8 : 7, events);
      if (currentId === state.dealerId) replacement = last;
      if (state.phase === 'finished') break;
    }
    if (state.phase !== 'finished' && isXinjinV2(state.rules)) {
      // v2 天胡带王：亮王补牌后庄家胡照样算天胡（原来补了牌就算自摸），鬼每张照加 1 番。
      stage(state, 'discard', state.dealerId, { kind: 'original-hand', userId: state.dealerId, cardId: null });
      const pending = state.rules.baoJiao === 1 ? state.players.map(item => item.userId).filter(userId => canDeclareOpening(state, userId)) : [];
      if (pending.length) { state.phase = 'declaring'; state.openingDeclare = { pending }; }
    } else if (state.phase !== 'finished') stage(state, 'discard', state.dealerId,
      replacement ? { kind: 'replacement', userId: state.dealerId, cardId: replacement } : null);
  } else if (typed.type === 'bao' || typed.type === 'buBao') {
    if (typed.type === 'bao') {
      const current = player(state, id);
      // 庄家不能胡、只是打掉某张能报：先记下，出牌那张才算报叫（那时再播报叫）。
      if (id === state.dealerId && winning(state, id, state.source!, false) === null) current.declarePending = true;
      else {
        // 闲家锁住听的牌；庄家这手已经能胡，报了就只能胡，记下这手的牌面只为锁牌。
        current.declaredWaits = id === state.dealerId ? [...new Set(cards(state, handZone(id)).map(card => card.code))]
          : waitDetails(state, id, null)!.map(wait => wait.code);
        current.declaredBonusIds = [...ids(state, bonusZone(id))];
        events.push({ type: 'declared', userId: id });
      }
    }
    const pending = state.openingDeclare!.pending.filter(userId => userId !== id);
    if (pending.length) state.openingDeclare = { pending };
    else { stage(state, 'discard', state.dealerId, state.source); state.openingDeclare = null; }
  } else if (typed.type === 'draw') {
    const next = ids(state, 'deck')[0];
    if (!next) drawEnd(state, events);
    else if (isSpecial(physical(state, next).code) && !autoBonus(state, id)) {
      // v2 摸到鬼进手，自己点偷；不偷就留在手里（DEC-20261108-起手依次偷）。
      move(state, 'deck', handZone(id), [next]);
      delete player(state, id).touPassed;
      events.push({ type: 'replacement', userId: id, card: physical(state, next), remaining: ids(state, 'deck').length });
      stage(state, 'discard', id, { kind: 'replacement', userId: id, cardId: next });
    } else if (isSpecial(physical(state, next).code) ||
      (state.rules.qiToWang === 1 && ordinaryRank(physical(state, next).code) === 7)) {
      move(state, 'deck', handZone(id), [next]);
      const last = replenish(state, id, fullSize(state, id), events);
      if (state.phase !== 'finished') stage(state, 'discard', id, { kind: 'replacement', userId: id, cardId: last! });
    } else {
      move(state, 'deck', 'table', [next]);
      events.push({ type: 'flip', userId: id, card: physical(state, next), remaining: ids(state, 'deck').length });
      openResponse(state, { kind: 'flip', userId: id, cardId: next }, events);
    }
  } else if (typed.type === 'discard' && !player(state, id).declarePending) {
    move(state, handZone(id), 'table', [typed.cardId]);
    state.rules.__discards = Number(state.rules.__discards ?? 0) + 1;
    events.push({ type: 'discard', userId: id, card: physical(state, typed.cardId) });
    openResponse(state, { kind: 'discard', userId: id, cardId: typed.cardId }, events);
  } else if (typed.type === 'declare' || typed.type === 'discard') {
    const current = player(state, id), bonusIds = [...ids(state, bonusZone(id))];
    delete current.declarePending;
    const waits = declarationFaces(state, id, typed.cardId, bonusIds);
    requireCondition(state.rules.baoJiao === 1 && (current.declaredWaits ?? null) === null && waits &&
      canDeclare(state, id, typed.cardId, bonusIds), 'INVALID_ACTION', 'This discard cannot declare a legal wait.', 409);
    current.declaredWaits = waits; current.declaredBonusIds = bonusIds;
    move(state, handZone(id), 'table', [typed.cardId]);
    state.rules.__discards = Number(state.rules.__discards ?? 0) + 1;
    events.push({ type: 'discard', userId: id, card: physical(state, typed.cardId), declared: true });
    openResponse(state, { kind: 'discard', userId: id, cardId: typed.cardId }, events);
  } else performMeld(state, id, typed, false, events);
  assertXinjinRound(state);
  return { snapshot: state, events, ...(state.outcome ? { confirmedScores: [{ eventId: `xj:${state.number}:final`,
    postings: state.outcome.payments.postings, transfers: state.outcome.payments.transfers }],
    settlement: state.outcome.payments.postings, nextRoundContext: state.outcome.nextRoundContext } : {}) };
}
export function assertXinjinRound(state: XinjinRound): void {
  requireCondition(state.version === XINJIN_INDEPENDENT_VERSION, 'XINJIN_RULES_VERSION_REQUIRED', 'Unknown round version.', 409);
  assertXinjinOptionsSupported(state.rules);
  assertCardState(state.cards);
  const capacity = xinjinPackSpecification(state.rules.wangNum as number)
    .flatMap(entry => Array<number>(entry.count).fill(entry.code)).sort((a, b) => a - b);
  requireCondition(isDeepStrictEqual(state.cards.pack.map(card => card.code).sort((a, b) => a - b), capacity) &&
    state.players.some(item => item.userId === state.dealerId) &&
    ['opening', 'touing', 'declaring', 'discard', 'draw', 'response', 'finished'].includes(state.phase),
  'INVALID_XINJIN_STATE', 'Physical pack and turn phase must be consistent.', 500);
  const pending = state.openingDeclare?.pending;
  requireCondition(state.phase === 'declaring' ? Array.isArray(pending) && pending.length > 0 && new Set(pending).size === pending.length &&
    pending.every(userId => state.players.some(item => item.userId === userId) && (player(state, userId).declaredWaits ?? null) === null)
    : pending === undefined,
  'INVALID_XINJIN_STATE', 'The opening declaration window must list undecided players only while it is open.', 500);
  const discarded = new Set(ids(state, 'discards'));
  const folded = Object.entries(state.folds ?? {});
  requireCondition(folded.every(([userId, cardIds]) => state.players.some(item => item.userId === userId) && cardIds.every(cardId => discarded.delete(cardId))),
  'INVALID_XINJIN_STATE', 'Folded cards must be distinct discards of seated players.', 500);
  const touing = state.openingTou?.pending;
  requireCondition(state.phase === 'touing' ? Array.isArray(touing) && touing.length > 0 && new Set(touing).size === touing.length &&
    touing.every(userId => state.players.some(item => item.userId === userId)) && touing[0] === state.activeId
    : touing === undefined,
  'INVALID_XINJIN_STATE', 'The opening tou turn must list the remaining players, current one first, only while it is open.', 500);
  for (const current of state.players) {
    const waits = current.declaredWaits, bonusIds = current.declaredBonusIds;
    requireCondition(current.declarePending === undefined || current.declarePending === true && waits === null &&
      current.userId === state.dealerId && ['declaring', 'discard'].includes(state.phase) && state.activeId === current.userId,
    'INVALID_XINJIN_STATE', 'Only the dealer can hold an opening declaration until the first discard.', 500);
    requireCondition(waits === undefined && bonusIds === undefined || waits === null && bonusIds === null ||
      Array.isArray(waits) && waits.length > 0 && waits.every(value => Number.isSafeInteger(value) && value > 0) && new Set(waits).size === waits.length &&
      Array.isArray(bonusIds) && new Set(bonusIds).size === bonusIds.length &&
      bonusIds.every(cardId => typeof cardId === 'string' && ids(state, bonusZone(current.userId)).includes(cardId)),
    'INVALID_XINJIN_STATE', 'Declared wait and bonus snapshots must be paired and valid.', 500);
    requireCondition(isDeepStrictEqual(current.melds.flatMap(meld => meld.cardIds).sort(), [...ids(state, meldZone(current.userId))].sort()),
      'INVALID_XINJIN_STATE', 'Meld references must match the physical zone.', 500);
    const passed = current.touPassed;
    requireCondition(passed === undefined || Array.isArray(passed) && passed.length > 0 && new Set(passed).size === passed.length &&
      passed.every(rank => Number.isSafeInteger(rank) && (rank >= GHOST_RANK && rank <= 13 || rank > GANG_PASSED && rank <= GANG_PASSED + 13)),
    'INVALID_XINJIN_STATE', 'Passed tou ranks must be distinct card ranks.', 500);
    if (state.phase === 'finished') continue;
    const expected = fullSize(state, current.userId) - (state.phase === 'touing' ? current.userId === state.dealerId ? 0 : 1
      : ['opening', 'declaring', 'discard'].includes(state.phase) && state.activeId === current.userId ? 0 : 1);
    requireCondition(ids(state, handZone(current.userId)).length === expected,
      'INVALID_XINJIN_STATE', 'Concealed hand count is inconsistent.', 500);
    // v2 鬼自己点偷，可以留在手里（DEC-20261108-起手依次偷）。
    requireCondition(state.phase === 'opening' || manualTou(state.rules) || cards(state, handZone(current.userId)).every(card =>
      !isSpecial(card.code) && !(state.rules.qiToWang === 1 && ordinaryRank(card.code) === 7)),
    'INVALID_XINJIN_STATE', 'Unprocessed reward cards cannot remain in a playable hand.', 500);
  }
  requireCondition(state.phase === 'response' ? state.claims?.id === decision(state) && ids(state, 'table').length === 1
    : state.claims === null && (state.phase === 'finished' || ids(state, 'table').length === 0),
  'INVALID_XINJIN_STATE', 'Public card and response phase must agree.', 500);
}
export function viewXinjinRound(state: XinjinRound, id: string) {
  player(state, id);
  return structuredClone({ version: state.version, number: state.number, phase: state.phase,
    dealerId: state.dealerId, activeId: state.activeId, decisionId: decision(state),
    cards: projectCardState(state.cards, id),
    players: state.players.map(item => ({ userId: item.userId, seat: item.seat, declared: item.declaredWaits !== null,
      melds: structuredClone(item.melds), ...(item.userId === id ? { declaredWaits: item.declaredWaits } : {}) })),
    legalActions: xinjinLegalActions(state, id), responses: state.claims ? projectClaims(state.claims, id) : null,
    outcome: state.outcome ? { reason: state.outcome.reason, postings: state.outcome.payments.postings,
      winners: state.outcome.winners.map(winner => ({ userId: winner.userId, redPoints: winner.win.redPoints,
        blackPoints: winner.win.blackPoints, scoreUnits: winner.win.scoreUnits })) } : null });
}
/** 一家翻完到下一家翻之间的间隔：原版翻牌亮大牌约 1 秒再缩进出牌区。 */
export const XINJIN_FLIP_DELAY_MS = 1500;
export function xinjinTimedAction(state: XinjinRound, id: string) {
  const actions = xinjinLegalActions(state, id);
  if (!actions.length) return null;
  // 起手报叫 15 秒不点算不报。
  if (state.phase === 'declaring') return { userId: id, decisionId: decision(state), delayMs: xinjinTurnSeconds(state) * 1000,
    action: actions.find(action => action.type === 'buBao')! };
  // 起手偷牌 15 秒不点算不偷（DEC-20261108-起手依次偷）。
  if (state.phase === 'touing') return { userId: id, decisionId: decision(state), delayMs: xinjinTurnSeconds(state) * 1000,
    action: actions.find(action => action.type === 'guo')! };
  const hu = state.phase === 'response' ? actions.find(action => action.type === 'respond' && action.choiceId !== null &&
    (state.claims!.offers.find(offer => offer.id === action.choiceId)!.action as Move).type === 'hu') : actions.find(action => action.type === 'hu');
  const v2 = isXinjinV2(state.rules);
  // v2 轮到翻牌、只能翻：隔一下自动翻，前一家翻的牌看清了再翻下一家（DEC-20261108-一家一家翻）。
  if (v2 && state.phase === 'draw' && actions.every(action => action.type === 'draw'))
    return { userId: id, decisionId: decision(state), delayMs: XINJIN_FLIP_DELAY_MS, action: actions[0]! };
  // v2 要牌超时：能胡就胡，能碰就碰，其余过。
  const peng = v2 && state.phase === 'response' ? actions.find(action => action.type === 'respond' && action.choiceId !== null &&
    (state.claims!.offers.find(offer => offer.id === action.choiceId)!.action as Move).type === 'peng') : undefined;
  const fallback = peng ?? (state.phase === 'response' ? actions.find(action => action.type === 'respond' && action.choiceId === null)
    : actions.find(action => action.type === 'begin' || action.type === 'draw') ??
      (v2 ? autoDiscard(state, id, actions) : undefined) ?? actions.find(action => action.type === 'discard') ??
      // 手里只剩鬼打不出去：偷鬼。
      actions.find(action => action.type === 'tou'));
  // v2 每步 15 秒（E8）；v1 老桌照旧。
  return { userId: id, decisionId: decision(state), delayMs: xinjinTurnSeconds(state) * 1000, action: hu ?? fallback! };
}
/** 托管打牌：先打凑不成 14、也没有同点的牌，同等情况下先打红点少的。 */
function autoDiscard(state: XinjinRound, id: string, actions: XinjinAction[]) {
  const handCards = cards(state, handZone(id)).filter(card => !isSpecial(card.code));
  const score = (cardId: string) => {
    const card = physical(state, cardId), rank = ordinaryRank(card.code);
    const paired = handCards.some(other => other.id !== cardId && (ordinaryRank(other.code) + rank === 14 || ordinaryRank(other.code) === rank));
    const redPoint = [1, 3].includes(Math.floor(card.code / 100)) ? (rank >= 11 ? 1 : rank) : 0;
    return (paired ? 100 : 0) + redPoint;
  };
  return actions.filter(action => action.type === 'discard')
    .sort((a, b) => score((a as { cardId: string }).cardId) - score((b as { cardId: string }).cardId))[0];
}

/**
 * 原版番型编号（ENCardType），小结算按它挂番型图：全红 6、全黑 7、天胡 2、地胡 3、报叫 11、恰二十 8（金二十，播金二十动效）、
 * 暗四对 14（图是「对子」）、红五十 26（新津显示「红 N」）、黑五十 27、金钩钓 28（大吊车）、龙对 110（原版有编号没有图，小结算不挂图，热更新脚本拿它播龙对特效）。
 */
const CARD_TYPES: Partial<Record<string, number>> = { quanHong: 6, quanHei: 7, tianHu: 2, diHu: 3, baoJiao: 11,
  qia20: 8, anDui: 14, hong50: 26, hei50: 27, jinGouDiao: 28, longDui: 110 };
/** 手里加摆出的牌的红点、黑点（J/Q/K 各 1 点，鬼不算），牌桌底部和小结算显示（E3）。 */
export function xinjinPoints(state: XinjinRound, id: string) {
  const current = hand(state, id);
  const ordinary = [...current.concealed, ...current.melds.flatMap(meld => meld.cards)].filter(card => !isSpecial(card.code));
  const isRed = (code: number) => [1, 3].includes(Math.floor(code / 100));
  const sum = (list: typeof ordinary) => list.reduce((total, card) => total + (ordinaryRank(card.code) >= 11 ? 1 : ordinaryRank(card.code)), 0);
  return { red: sum(ordinary.filter(card => isRed(card.code))), black: sum(ordinary.filter(card => !isRed(card.code))) };
}
/** 小结算每家的番型和红黑点；没胡的人也算出红黑点给大家看。 */
export function xinjinSettlementBrand(state: XinjinRound, id: string) {
  const winner = state.outcome?.winners.find(item => item.userId === id);
  if (!winner) {
    // 流局查叫有叫的人，小结算写他能胡的最大番。
    const points = xinjinPoints(state, id), called = state.outcome?.called?.find(item => item.userId === id);
    return { cardType: [], fanNum: called?.fan ?? 0, pointNum: points.red, blackPoint: points.black };
  }
  return { cardType: winner.win.items.flatMap(item => CARD_TYPES[item.pattern] ? [CARD_TYPES[item.pattern]!] : []),
    fanNum: winner.win.cappedFan, pointNum: winner.win.redPoints, blackPoint: winner.win.blackPoints };
}

/** 原版可胡提示（E7）：出牌时每张能打的牌打出去后胡哪几张、各几番、还剩几张；chuCard 为 0 表示当前这手（报叫后）。 */
export function xinjinJiaoTishi(state: XinjinRound, id: string) {
  const huInfo = (waits: ReturnType<typeof waitDetails>) => (waits ?? []).map(wait => ({ huCard: wait.code, num: wait.left, fanNum: wait.fan }));
  if (state.phase === 'finished' || !state.players.some(item => item.userId === id)) return [];
  if (!xinjinLegalActions(state, id).some(action => action.type === 'discard' || action.type === 'declare')) {
    const waits = waitDetails(state, id, null);
    return waits ? [{ chuCard: 0, huInfo: huInfo(waits) }] : [];
  }
  const tips: { chuCard: number; huInfo: { huCard: number; num: number; fanNum: number }[] }[] = [];
  for (const card of cards(state, handZone(id))) {
    if (tips.some(tip => tip.chuCard === card.code)) continue;
    const waits = waitDetails(state, id, card.id);
    if (waits) tips.push({ chuCard: card.code, huInfo: huInfo(waits) });
  }
  return tips;
}

/** 出牌、要牌的时限：v2 一律 15 秒；老桌出牌 30 秒、要牌 15 秒。 */
export function xinjinTurnSeconds(state: XinjinRound) {
  return isXinjinV2(state.rules) || state.phase === 'response' ? 15 : 30;
}

/** 起手报叫窗口：几家一起选，别人先选了不影响自己这手（跟要牌窗口一样按窗口核对）。 */
export function xinjinOpeningWindow(state: XinjinRound, id: string): string | null {
  return state.phase === 'declaring' && state.openingDeclare?.pending.includes(id) ? decision(state) : null;
}
