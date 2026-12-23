/**
 * The cooldown timers a client runs for itself. For an ordinary spell the
 * server announces nothing: a client starts the global cooldown at its own
 * `SMSG_SPELL_START` and the spell's at its own `SMSG_SPELL_GO`, both from its
 * own Spell.dbc, with the modifiers and the haste it has been told of. The
 * module serves those columns raw (`clientCooldown`, module/PROTOCOL.md,
 * "Spellbook, cooldowns, talents"); this file is what a client makes of them.
 * Every rule here reads what a client holds. The arithmetic is the core's
 * (`Player::AddSpellAndCategoryCooldowns`, `Spell::TriggerGlobalCooldown`,
 * `Creature::AddSpellCooldown`), so the two sides end at the same moment.
 */

import type { ClientCooldown, CooldownEventData, InitialSpellsData, ItemSpell, SpellCooldownData } from "./protocol";

/** What the timers read of the character, at the moment they are asked. */
export interface CooldownSources {
  /** The character's class id (`Classes`), once its create block has served it. */
  classId(): number | undefined;
  /** `UNIT_MOD_CAST_SPEED`: 1 with no haste, less with it. */
  castSpeed(): number | undefined;
  /** Every spell id in the spellbook. */
  book(): Iterable<number>;
  /** A spell's name, which its ranks share. */
  name(spellId: number): string | undefined;
  /** Every item id worn or carried. */
  carried(): Iterable<number>;
  /** The item id behind an item's guid. */
  itemId(guid: string): number | undefined;
  /** Whether the item is a potion, whose cooldown waits for the end of combat. */
  isPotion(itemId: number): boolean;
}

export interface CooldownRow {
  readonly spellId: number;
  readonly readyAt: number | undefined;
  readonly cooldownMs: number | undefined;
  /** The item whose use started it. */
  readonly itemId?: number;
  readonly seq: number;
  readonly ts: number;
}

/** Where an event sits in the stream. */
export interface At {
  readonly seq: number;
  readonly ts: number;
}

const ATTR0_USES_RANGED_SLOT = 0x00000002;
const ATTR0_IS_ABILITY = 0x00000010;
const ATTR0_PASSIVE = 0x00000040;
const ATTR0_COOLDOWN_ON_EVENT = 0x02000000;
const ATTR3_IGNORE_CASTER_MODIFIERS = 0x20000000;
const ATTR6_NO_CATEGORY_COOLDOWN_MODS = 0x80000000;
/** `SPELL_CATEGORY_FLAG_COOLDOWN_STARTS_ON_EVENT`, SpellCategory.dbc. */
const CATEGORY_STARTS_ON_EVENT = 0x04;
const DMG_CLASS_MELEE = 2;
const DMG_CLASS_RANGED = 3;

/** `SpellModOp`: the two the module serves. */
const MOD_COOLDOWN = 11;
const MOD_GLOBAL_COOLDOWN = 21;

const SPELL_FAILED_INTERRUPTED = 40;

const GCD_MIN_MS = 1000;
const GCD_MAX_MS = 1500;
/** The global cooldown category haste shortens. */
const GCD_HASTED_CATEGORY = 133;
/** An item just put on waits this long before its use (`Player::ApplyEquipCooldown`). */
const EQUIP_COOLDOWN_MS = 30_000;
/** The core answers a cast it refuses of a cooldown-on-event spell with a `SMSG_COOLDOWN_EVENT` in the same breath. */
const REFUSED_WITHIN_MS = 50;

/** Class id -> the `SpellFamilyNames` its modifiers reach. */
const CLASS_FAMILY: Readonly<Record<number, number>> = { 1: 4, 2: 10, 3: 9, 4: 8, 5: 6, 6: 15, 7: 11, 8: 3, 9: 5, 11: 7 };

const has = (word: number | undefined, bit: number): boolean => ((word ?? 0) & bit) !== 0;

function startsOnEvent(f: ClientCooldown | undefined): boolean {
  return f !== undefined && (has(f.attributes, ATTR0_COOLDOWN_ON_EVENT) || has(f.categoryFlags, CATEGORY_STARTS_ON_EVENT));
}

/** A spell's timers as its row or its item states them, before any modifier. */
interface Timers {
  readonly recovery: number;
  readonly category: number;
  readonly categoryRecovery: number;
}

export class CooldownTimers {
  private readonly facts = new Map<number, ClientCooldown>();
  private readonly itemUses = new Map<number, readonly ItemSpell[]>();
  private readonly own = new Map<number, CooldownRow>();
  private readonly pet = new Map<number, CooldownRow>();
  /** Item uses waiting because the item was just put on: that wait is the one spell's, not its category's. */
  private readonly justEquipped = new Set<number>();
  /** StartRecoveryCategory -> the global cooldown last started in it. */
  private readonly globals = new Map<number, { readonly readyAt: number; readonly ms: number } & At>();
  /** `<op>:<flat|pct>:<family bit>` -> the total the server last gave. */
  private readonly mods = new Map<string, number>();
  /** Our cast between its SMSG_SPELL_START and its SMSG_SPELL_GO. */
  private preparing: { readonly spellId: number; readonly globalCategory: number | undefined; readonly itemId: number | undefined } | undefined;
  /** Spells an SMSG_SPELL_COOLDOWN gave a time since our last cast began: that time stands over the DBC's. */
  private readonly announced = new Set<number>();
  private refused: { readonly spellId: number; readonly ts: number } | undefined;

  constructor(private readonly from: CooldownSources) {}

  // ---------------------------------------------------------------- facts

  learn(spellId: number, facts: ClientCooldown | undefined): void {
    if (facts !== undefined) this.facts.set(spellId, facts);
  }

  learnItem(itemId: number, spells: readonly ItemSpell[] | undefined): void {
    const uses = (spells ?? []).filter((s) => s.trigger === 0 || s.trigger === 5);
    this.itemUses.set(itemId, uses);
    for (const s of uses) this.learn(s.spellId, s.clientCooldown);
  }

  modifier(kind: "flat" | "pct", d: { readonly bit: number; readonly op: number; readonly total: number }): void {
    this.mods.set(`${d.op}:${kind}:${d.bit}`, d.total);
  }

  /** A replay restates every modifier that is not zero, so the ones held go first. */
  forgetModifiers(): void {
    this.mods.clear();
  }

  // ---------------------------------------------------------------- events

  /** `SMSG_INITIAL_SPELLS`: every running cooldown of the character's own, restated. */
  restate(d: InitialSpellsData, at: At): void {
    this.own.clear();
    this.justEquipped.clear();
    for (const cd of d.cooldowns) {
      const infinite = cd.categoryCooldownMs === 0x80000000;
      const ms = cd.cooldownMs || cd.categoryCooldownMs;
      this.own.set(cd.spellId, row(cd.spellId, infinite ? undefined : ms, infinite ? Number.POSITIVE_INFINITY : at.ts + ms, cd.itemId || undefined, at));
    }
    // The core leaves out the spells sharing a category when their time is
    // the cast spell's own; a client works them out from it.
    for (const cd of d.cooldowns) {
      const f = this.facts.get(cd.spellId);
      if (f === undefined || cd.itemId !== 0 || cd.category !== 0 || !f.category || !f.categoryRecoveryMs) continue;
      if (f.recoveryMs !== undefined && f.recoveryMs !== f.categoryRecoveryMs) continue;
      const main = this.own.get(cd.spellId)!;
      for (const s of this.sharing(cd.spellId, f.category, undefined)) {
        if (!this.own.has(s.spellId)) this.own.set(s.spellId, { ...main, spellId: s.spellId });
      }
    }
  }

  /** Our own `SMSG_SPELL_START`: the global cooldown runs from here, cast time or none. */
  castStarted(d: { readonly spellId: number; readonly triggered?: boolean | undefined; readonly castItemGuid?: string | undefined }, at: At): void {
    if (d.triggered === true) return;
    this.announced.clear();
    const f = this.facts.get(d.spellId);
    const itemId = d.castItemGuid === undefined ? undefined : this.itemBehind(d.castItemGuid, d.spellId);
    this.preparing = { spellId: d.spellId, globalCategory: this.startGlobal(f, at), itemId };
  }

  /** Our own `SMSG_SPELL_GO`: the spell went off, and its cooldown runs from here. */
  castWent(d: { readonly spellId: number; readonly triggered?: boolean | undefined; readonly castItemGuid?: string | undefined }, at: At): void {
    const prepared = this.preparing?.spellId === d.spellId ? this.preparing : undefined;
    if (prepared !== undefined) this.preparing = undefined;
    const itemId = d.castItemGuid === undefined ? undefined : (prepared?.itemId ?? this.itemBehind(d.castItemGuid, d.spellId));
    const f = this.facts.get(d.spellId);
    if (d.triggered === true && d.castItemGuid === undefined) return;
    if (has(f?.attributes, ATTR0_PASSIVE)) return;
    // A cooldown that waits for something to end (an aura, a fight after a
    // potion): not ready, and no time to give until SMSG_COOLDOWN_EVENT.
    const waits = startsOnEvent(f) || (itemId !== undefined && this.from.isPotion(itemId));
    this.start(d.spellId, itemId, at, waits);
  }

  /** `SMSG_SPELL_FAILURE` for our own cast: one interrupted before it went off gives its global cooldown back. */
  castFailed(d: { readonly spellId: number; readonly result: number }): void {
    const cast = this.preparing;
    if (cast === undefined || cast.spellId !== d.spellId) return;
    this.preparing = undefined;
    if (d.result === SPELL_FAILED_INTERRUPTED && cast.globalCategory !== undefined) this.globals.delete(cast.globalCategory);
  }

  /** `SMSG_CAST_FAILED`. */
  castRefused(spellId: number, ts: number): void {
    this.refused = { spellId, ts };
  }

  /** `SMSG_SPELL_COOLDOWN`: times the client could not have worked out; a 0 is the global cooldown alone. */
  announce(d: SpellCooldownData, whose: "own" | "pet", at: At): void {
    for (const cd of d.cooldowns) {
      if (cd.cooldownMs === 0) {
        if (whose === "own" && has(d.flags, 1)) this.startGlobal(cd.clientCooldown ?? this.facts.get(cd.spellId), at);
        continue;
      }
      this[whose].set(cd.spellId, row(cd.spellId, cd.cooldownMs, at.ts + cd.cooldownMs, undefined, at));
      if (whose === "own") this.announced.add(cd.spellId);
    }
  }

  /** `SMSG_COOLDOWN_EVENT`: the wait is over and the cooldown starts. */
  event(d: CooldownEventData, whose: "own" | "pet", at: At): void {
    const held = this[whose].get(d.spellId);
    if (!this.facts.has(d.spellId)) {
      this[whose].set(d.spellId, row(d.spellId, undefined, undefined, held?.itemId, at));
      return;
    }
    // Sent twice as an aura ends, and behind a refused cast: neither starts anything.
    if (held?.readyAt !== undefined && Number.isFinite(held.readyAt) && held.readyAt > at.ts) return;
    // One event to a refusal: the next is the wait's own end, in the same millisecond or not.
    const refused = this.refused;
    if (refused?.spellId === d.spellId) {
      this.refused = undefined;
      if (at.ts - refused.ts <= REFUSED_WITHIN_MS) return;
    }
    if (whose === "pet") this.startPet(d.spellId, at);
    else this.start(d.spellId, held?.itemId, at, false);
  }

  /**
   * `SMSG_CLEAR_COOLDOWN`. The server names the rank that was cast and frees
   * the ranks its category held with it without a word (Cold Snap,
   * Preparation). Another spell of the category stays held there, a Fire Ward
   * behind a cleared Frost Ward, so it stays here.
   */
  clear(spellId: number, whose: "own" | "pet"): void {
    const c = this[whose].get(spellId);
    this[whose].delete(spellId);
    const name = this.from.name(spellId);
    if (c === undefined || name === undefined) return;
    for (const [id, other] of this[whose]) if (other.seq === c.seq && this.from.name(id) === name) this[whose].delete(id);
  }

  /** `SMSG_MODIFY_COOLDOWN`: a running cooldown's end moves. */
  shift(d: { readonly spellId: number; readonly deltaMs: number }, whose: "own" | "pet"): void {
    const c = this[whose].get(d.spellId);
    if (c?.readyAt !== undefined) this[whose].set(d.spellId, { ...c, readyAt: c.readyAt + d.deltaMs });
  }

  /** `SMSG_ITEM_COOLDOWN`: an item with a use effect was just put on. */
  equipped(d: { readonly itemGuid: string; readonly spellId: number }, at: At): void {
    this.justEquipped.add(d.spellId);
    this.own.set(d.spellId, row(d.spellId, EQUIP_COOLDOWN_MS, at.ts + EQUIP_COOLDOWN_MS, this.from.itemId(d.itemGuid), at));
  }

  /** `SMSG_PET_SPELLS`: the pet's bar, with every cooldown it has running. */
  petBar(
    spells: readonly { readonly spellId?: number | undefined; readonly clientCooldown?: ClientCooldown | undefined }[],
    cooldowns: readonly { readonly spellId: number; readonly cooldownMs: number; readonly categoryCooldownMs: number }[],
    at: At,
  ): void {
    this.pet.clear();
    for (const s of spells) if (s.spellId !== undefined) this.learn(s.spellId, s.clientCooldown);
    this.petSpells = [...new Set(spells.flatMap((s) => (s.spellId === undefined ? [] : [s.spellId])))];
    for (const cd of cooldowns) {
      const infinite = cd.categoryCooldownMs === 0x80000000;
      const ms = cd.cooldownMs || cd.categoryCooldownMs;
      this.pet.set(cd.spellId, row(cd.spellId, infinite ? undefined : ms, infinite ? Number.POSITIVE_INFINITY : at.ts + ms, undefined, at));
    }
  }
  private petSpells: readonly number[] = [];

  /** The pet's own `SMSG_SPELL_GO`. */
  petWent(d: { readonly spellId: number; readonly triggered?: boolean | undefined }, at: At): void {
    if (d.triggered !== true) this.startPet(d.spellId, at);
  }

  // ---------------------------------------------------------------- reads

  /** Whether the spell is one with a timer of any kind that is not a passive: what an action bar holds. */
  castable(spellId: number): boolean {
    const f = this.facts.get(spellId);
    return f !== undefined && !has(f.attributes, ATTR0_PASSIVE);
  }

  /** The character's own running cooldowns, by spell id; the global cooldown is not among them. */
  running(now: number): CooldownRow[] {
    const rows = new Map(this.own);
    // An item's category holds the uses of whatever is carried now, an item
    // looted since or first seen after a login included.
    for (const c of live(this.own, now)) {
      if (c.itemId === undefined || c.readyAt === undefined || this.justEquipped.has(c.spellId)) continue;
      const t = this.timers(c.spellId, c.itemId, undefined);
      if (t === undefined || t.category === 0 || t.categoryRecovery === 0) continue;
      const readyAt = c.readyAt - (t.recovery || t.categoryRecovery) + t.categoryRecovery;
      for (const s of this.sharing(c.spellId, t.category, c.itemId)) {
        if (!rows.has(s.spellId)) rows.set(s.spellId, row(s.spellId, c.cooldownMs === undefined ? undefined : t.categoryRecovery, readyAt, s.itemId, c));
      }
    }
    return live(rows, now);
  }

  petRunning(now: number): CooldownRow[] {
    return live(this.pet, now);
  }

  /**
   * The spells of the book and the uses of carried items that the global
   * cooldown alone, or longest, holds back at `now`.
   */
  globalRows(now: number): CooldownRow[] {
    const running = [...this.globals].filter(([, g]) => g.readyAt > now);
    if (running.length === 0) return [];
    const byCategory = new Map(running);
    const own = new Map(this.running(now).map((c) => [c.spellId, c]));
    const out = new Map<number, CooldownRow>();
    const add = (spellId: number, itemId: number | undefined): void => {
      const f = this.facts.get(spellId);
      if (f === undefined || out.has(spellId) || has(f.attributes, ATTR0_PASSIVE)) return;
      const g = byCategory.get(f.startRecoveryCategory ?? 0);
      if (g === undefined) return;
      const c = own.get(spellId);
      if (c !== undefined && (c.readyAt === undefined ? true : c.readyAt >= g.readyAt)) return;
      out.set(spellId, row(spellId, g.ms, g.readyAt, itemId, g));
    };
    for (const id of this.from.book()) add(id, undefined);
    for (const itemId of this.from.carried()) for (const s of this.itemUses.get(itemId) ?? []) add(s.spellId, itemId);
    return [...out.values()].sort((a, b) => a.spellId - b.spellId);
  }

  // ---------------------------------------------------------------- rules

  private startGlobal(f: ClientCooldown | undefined, at: At): number | undefined {
    let ms = f?.startRecoveryMs ?? 0;
    if (f === undefined || ms === 0) return undefined;
    // Only one of 1 to 1.5 s takes modifiers, and it never leaves that range.
    if (ms >= GCD_MIN_MS && ms <= GCD_MAX_MS) {
      ms = this.modified(ms, MOD_GLOBAL_COOLDOWN, f);
      if (
        f.startRecoveryCategory === GCD_HASTED_CATEGORY && f.startRecoveryMs === GCD_MAX_MS &&
        f.dmgClass !== DMG_CLASS_MELEE && f.dmgClass !== DMG_CLASS_RANGED &&
        !has(f.attributes, ATTR0_USES_RANGED_SLOT) && !has(f.attributes, ATTR0_IS_ABILITY)
      ) {
        ms = Math.trunc(ms * (this.from.castSpeed() ?? 1));
      }
      ms = Math.min(GCD_MAX_MS, Math.max(GCD_MIN_MS, ms));
    }
    const category = f.startRecoveryCategory ?? 0;
    this.globals.set(category, { readyAt: at.ts + ms, ms, seq: at.seq, ts: at.ts });
    return category;
  }

  private start(spellId: number, itemId: number | undefined, at: At, waits: boolean): void {
    const f = this.facts.get(spellId);
    const t = this.timers(spellId, itemId, f);
    if (t === undefined || (t.recovery <= 0 && t.categoryRecovery <= 0)) return;
    const recovery = this.modified(t.recovery, MOD_COOLDOWN, f);
    const shared = has(f?.attributesEx6, ATTR6_NO_CATEGORY_COOLDOWN_MODS) ? t.categoryRecovery : this.modified(t.categoryRecovery, MOD_COOLDOWN, f);
    if (recovery === 0 && shared === 0) return;
    this.justEquipped.delete(spellId);
    const set = (id: number, ms: number, item: number | undefined): void => {
      this.own.set(id, waits ? row(id, undefined, Number.POSITIVE_INFINITY, item, at) : row(id, ms, at.ts + ms, item, at));
    };
    if (!this.announced.has(spellId)) set(spellId, recovery || shared, itemId);
    if (t.category === 0 || shared === 0) return;
    for (const s of this.sharing(spellId, t.category, itemId)) if (!this.announced.has(s.spellId)) set(s.spellId, shared, s.itemId);
  }

  /** A pet's cast (`Creature::AddSpellCooldown`): the category's time when it has one, for the spell itself too. */
  private startPet(spellId: number, at: At): void {
    const f = this.facts.get(spellId);
    if (f === undefined) return;
    const shared = f.category ? this.modified(f.categoryRecoveryMs ?? 0, MOD_COOLDOWN, f) : 0;
    const ms = shared || this.modified(f.recoveryMs ?? 0, MOD_COOLDOWN, f);
    if (ms === 0) return;
    const ids = shared === 0 ? [] : this.petSpells.filter((id) => this.facts.get(id)?.category === f.category);
    for (const id of new Set([spellId, ...ids])) this.pet.set(id, row(id, ms, at.ts + ms, undefined, at));
  }

  private timers(spellId: number, itemId: number | undefined, f: ClientCooldown | undefined): Timers | undefined {
    const use = itemId === undefined ? undefined : this.itemUses.get(itemId)?.find((s) => s.spellId === spellId);
    if (use !== undefined) return { recovery: use.cooldownMs ?? 0, category: use.category ?? 0, categoryRecovery: use.categoryCooldownMs ?? 0 };
    if (f === undefined) return undefined;
    return { recovery: f.recoveryMs ?? 0, category: f.category ?? 0, categoryRecovery: f.categoryRecoveryMs ?? 0 };
  }

  /**
   * What else a cooldown category holds back: an item's cast the uses of the
   * other items carried, any other cast the other spells of the book, within
   * one spell family.
   */
  private sharing(spellId: number, category: number, itemId: number | undefined): { spellId: number; itemId?: number }[] {
    const family = this.facts.get(spellId)?.family ?? 0;
    const kin = (id: number): boolean => id !== spellId && (this.facts.get(id)?.family ?? 0) === family;
    if (itemId === undefined) {
      return [...this.from.book()].filter((id) => kin(id) && this.facts.get(id)?.category === category).map((id) => ({ spellId: id }));
    }
    const out = new Map<number, { spellId: number; itemId?: number }>();
    for (const item of this.from.carried()) {
      for (const s of this.itemUses.get(item) ?? []) if (s.category === category && s.categoryCooldownMs !== undefined && kin(s.spellId)) out.set(s.spellId, { spellId: s.spellId, itemId: item });
    }
    return [...out.values()];
  }

  /**
   * A time under the modifiers that reach the spell: the server gives one
   * total per family bit, and a client adds up the bits the spell has. No
   * talent, glyph or set changes a cooldown on two bits of one spell.
   */
  private modified(base: number, op: number, f: ClientCooldown | undefined): number {
    if (base <= 0) return 0;
    if (f === undefined || f.familyFlags === undefined || has(f.attributesEx3, ATTR3_IGNORE_CASTER_MODIFIERS)) return base;
    const cls = this.from.classId();
    if (cls !== undefined && CLASS_FAMILY[cls] !== f.family) return base;
    let flat = 0;
    let pct = 0;
    for (let bit = 0; bit < 96; bit++) {
      if (!has(f.familyFlags[bit >> 5], 1 << (bit & 31))) continue;
      flat += this.mods.get(`${op}:flat:${bit}`) ?? 0;
      pct += this.mods.get(`${op}:pct:${bit}`) ?? 0;
    }
    return Math.max(0, Math.trunc(base + (base * pct) / 100 + flat));
  }

  /** The item a cast was used from; one already gone from the bags is found by the use it had. */
  private itemBehind(guid: string, spellId: number): number | undefined {
    const known = this.from.itemId(guid);
    if (known !== undefined) return known;
    for (const [itemId, uses] of this.itemUses) if (uses.some((s) => s.spellId === spellId)) return itemId;
    return undefined;
  }
}

function row(spellId: number, cooldownMs: number | undefined, readyAt: number | undefined, itemId: number | undefined, at: At): CooldownRow {
  return { spellId, readyAt, cooldownMs, ...(itemId === undefined ? {} : { itemId }), seq: at.seq, ts: at.ts };
}

function live(rows: ReadonlyMap<number, CooldownRow>, now: number): CooldownRow[] {
  return [...rows.values()].filter((c) => c.readyAt === undefined || c.readyAt > now).sort((a, b) => a.spellId - b.spellId);
}
