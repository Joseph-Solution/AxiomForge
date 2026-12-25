// Link names (docs/architecture/linking.md#link-names): a body's plainText reads each chip as its
// target's name. One LinkNames serves one attempt of a store call. Only plainText and linkTargets
// change here, so titles, bodies and the loops between them are fixed while it runs.

import { extractChips, extractPlainText, getDisplayName } from '../core/tiptap';
import type { EntityRow } from './backend';
import type { GraphTx } from './graphTx';

/** Where an untitled entity stands in the graph of names. */
interface NameGroup {
  /** The longest way down, through other groups, to an entity that isn't named by another untitled one. */
  depth: number;
  /** Who is in it, itself included: more than one when they are named after each other, in a loop. */
  members: readonly string[];
}

export class LinkNames {
  private readonly tx: GraphTx;
  /** Rows as they are now; null = it doesn't exist. */
  private readonly rows = new Map<string, EntityRow | null>();
  private readonly targets = new Map<string, string[]>();
  private readonly ownNames = new Map<string, string>();
  /** Untitled entities that are named, through chips, after each other share a group. */
  private readonly groups = new Map<string, NameGroup>();
  /**
   * What names lead to: an untitled entity's chip targets; null = not untitled, or not there. Every
   * target of one that is in here is in here too (see learn).
   */
  private readonly links = new Map<string, readonly string[] | null>();
  private learned = false;

  constructor(tx: GraphTx) {
    this.tx = tx;
  }

  /**
   * After a call's own writes:
   * 1. the bodies it changed are re-derived (their text, and the ids their chips point at);
   * 2. so are the bodies of every loop it closed or opened (a chip reads differently inside one),
   *    whether or not a name changed;
   * 3. so are the bodies linking to anything whose name changed, and so on until no name changes.
   * Always the lowest depth first, so every name a body reads is final, and a long chain of untitled
   * notes takes one derive each, not one per path.
   */
  async refresh(): Promise<void> {
    const written = this.tx.writtenEntityIds();
    if (written.length === 0) return;
    const before = await this.tx.storedEntities(written);
    const now = await this.tx.getEntities(written);
    /** What linking bodies read, as they last read it. */
    const read = new Map<string, string | null>();
    const pending = new Set<string>();
    const renamed: string[] = [];
    /** What these lead to, as untitled entities, isn't what it was: loops may have closed or opened. */
    const relinked = new Set<string>();
    written.forEach((id, i) => {
      const [stored, row] = [before[i], now[i]];
      this.rows.set(id, row);
      read.set(id, stored && namesOf(stored, ownName(stored)));
      // Rules write plainText without names (extractPlainText(content)), and rows rebuilt from an
      // Entity (upsertEntity) carry no linkTargets: derive both properly.
      const changed =
        row &&
        (!stored ||
          stored.content !== row.content ||
          stored.plainText !== row.plainText ||
          !sameIds(stored.linkTargets ?? [], row.linkTargets ?? []));
      if (changed) pending.add(id);
      // A purged entity has no name now: bodies must stop reading its old one.
      else if (this.namesRead(id) !== read.get(id)) renamed.push(id);
      if (stored?.content !== row?.content || isUntitled(stored) !== isUntitled(row)) {
        const now = isUntitled(row) ? this.targetsOf(id) : [];
        if (!sameIds(nameTargets(stored), now)) relinked.add(id);
      }
    });
    for (const id of await this.loopsChanged(relinked, new Map(written.map((id, i) => [id, before[i]])))) pending.add(id);
    await this.read([...pending].flatMap((id) => this.targetsOf(id)));

    for (;;) {
      // Awaits only when there is something to read: a constant number of reads per level (each is
      // an IPC call on desktop), and no long run of awaits that would cost Dexie its transaction.
      if (renamed.length > 0) {
        const hosts = await this.tx.queryEntities({ linkTargetIds: renamed.splice(0) });
        for (const host of hosts) {
          if (!this.rows.has(host.id)) this.rows.set(host.id, host);
          pending.add(host.id);
        }
        await this.read(hosts.flatMap((host) => this.targetsOf(host.id)));
      }
      if (pending.size === 0) return;
      // One body alone needs no order, and its loops only if it reads differently in one. Several do,
      // whatever their names say now: a body just written doesn't have its final name yet.
      if (pending.size > 1 || [...pending].some((id) => this.loopMatters(id))) await this.groupHosts(pending);
      let lowest = Infinity;
      for (const id of pending) lowest = Math.min(lowest, this.depthOf(id));
      for (const id of [...pending].filter((id) => this.depthOf(id) === lowest).sort()) {
        pending.delete(id);
        if (!read.has(id)) read.set(id, this.namesRead(id));
        this.derive(id);
        const names = this.namesRead(id);
        if (names === read.get(id)) continue;
        read.set(id, names);
        renamed.push(id);
      }
    }
  }

  /**
   * Everything in a loop that this call closed or opened: those that were in one with any of
   * `relinked`, or are now, where the two differ. Every loop that changed has one of them in it.
   * `before` holds the rows this call wrote, as they were stored.
   */
  private async loopsChanged(relinked: ReadonlySet<string>, before: ReadonlyMap<string, EntityRow | null>): Promise<string[]> {
    if (relinked.size === 0) return [];
    const targetsBefore = new Map([...before].map(([id, row]) => [id, nameTargets(row)]));
    await this.learn([...targetsBefore.values()].flat());
    const linksBefore = (id: string) => targetsBefore.get(id) ?? this.links.get(id) ?? [];
    const groupBefore = new Map<string, readonly string[]>();
    for (const members of groupsOf(relinked, linksBefore)) for (const id of members) groupBefore.set(id, members);

    this.group([...relinked].filter((id) => this.isUntitled(id)));
    const changed = new Set<string>();
    for (const id of relinked) {
      const [was, now] = [groupBefore.get(id) ?? [], this.groups.get(id)?.members ?? []];
      const same = was.length === now.length && was.every((member) => this.groups.get(member) === this.groups.get(id));
      if (!same) for (const member of [...was, ...now]) changed.add(member);
    }
    await this.read([...changed]);
    return [...changed].filter((id) => this.rows.get(id));
  }

  /** Re-derive every body that holds a chip, from all the rows there are. */
  async deriveAll(all: readonly EntityRow[]): Promise<void> {
    for (const row of all) this.rows.set(row.id, row);
    const hosts = all.map((row) => row.id).filter((id) => this.targetsOf(id).length > 0);
    await this.read(hosts.flatMap((id) => this.targetsOf(id)));
    await this.groupHosts(hosts);
    const depths = new Map(hosts.map((id) => [id, this.depthOf(id)]));
    for (const id of hosts.sort((a, b) => (depths.get(a) === depths.get(b) ? 0 : depths.get(a)! - depths.get(b)!))) this.derive(id);
  }

  /**
   * Re-derive one body from its chips' targets as they are now: its plainText, with each chip read
   * as its target's name, and the ids its chips point at (linkTargets). A chip whose target is
   * named, through chips, after this body itself reads as the target's name without its links:
   * otherwise two untitled notes that start by linking to each other would grow "x y x y …" with
   * every save. updatedAt is kept.
   */
  private derive(id: string): void {
    const row = this.rows.get(id);
    if (!row) return;
    const group = this.groups.get(id);
    const linkTargets = this.targetsOf(id);
    const plainText = extractPlainText(row.content, (targetId) => {
      const target = this.rows.get(targetId);
      if (!target) return null;
      return group && this.groups.get(targetId) === group ? this.ownNameOf(target) : getDisplayName(target);
    });
    if (plainText === row.plainText && sameIds(linkTargets, row.linkTargets ?? [])) return;
    const next = { ...row, plainText, linkTargets };
    this.rows.set(id, next);
    this.tx.putEntity(next);
  }

  /**
   * Put the untitled ones of `hosts` in their groups. What they are named after is followed through
   * the chips of untitled entities (a title fixes a name). Conservative: any chip counts, not only
   * those on the line the name is taken from.
   */
  private async groupHosts(hosts: Iterable<string>): Promise<void> {
    const ungrouped = [...hosts].filter((id) => this.isUntitled(id) && !this.groups.has(id));
    if (ungrouped.length === 0) return;
    for (const id of ungrouped) this.links.set(id, this.targetsOf(id));
    await this.learn(ungrouped.flatMap((id) => this.targetsOf(id)));
    this.group(ungrouped);
  }

  /**
   * Whether `id` reads differently inside a loop than outside one: only if a chip's target is named
   * after its own links. Most notes' first lines hold no chip, so most saves follow none.
   */
  private loopMatters(id: string): boolean {
    if (!this.isUntitled(id)) return false;
    return this.targetsOf(id).some((targetId) => {
      const target = this.rows.get(targetId);
      return targetId === id || (!!target && getDisplayName(target) !== this.ownNameOf(target));
    });
  }

  /**
   * Make `links` hold everything that `ids`, and the rows known so far, lead to through untitled
   * entities: at most one read, however far that is. The backend has only stored rows, so what this
   * call wrote is taken from `rows`, and the backend stops where it meets them. By now `rows` holds
   * everything the call wrote that leads anywhere (not an import's new links: they have no body).
   */
  private async learn(ids: readonly string[]): Promise<void> {
    const from = [...ids];
    if (!this.learned) {
      this.learned = true;
      for (const id of this.rows.keys()) {
        this.links.set(id, this.isUntitled(id) ? this.targetsOf(id) : null);
        from.push(...(this.links.get(id) ?? []));
      }
    }
    const unknown = [...new Set(from)].filter((id) => !this.links.has(id));
    if (unknown.length === 0) return;
    const found = await this.tx.followNameLinks({ ids: unknown, known: [...this.links.keys()] });
    for (const { id, targets } of found) this.links.set(id, targets);
    for (const id of [...unknown, ...found.flatMap(({ targets }) => targets)]) if (!this.links.has(id)) this.links.set(id, null);
  }

  /** Read these rows, unless they are known. */
  private async read(ids: readonly string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.rows.has(id));
    if (missing.length === 0) return;
    const rows = await this.tx.getEntities(missing);
    missing.forEach((id, i) => this.rows.set(id, rows[i]));
  }

  /**
   * Put each of `ids` in its group, from `links`. Those grouped before stay as they are: all they
   * are named after was grouped with them.
   */
  private group(ids: Iterable<string>): void {
    const next = (id: string) => (this.links.get(id) ?? []).filter((target) => this.links.get(target) && !this.groups.has(target));
    for (const members of groupsOf(ids, next)) {
      let depth = 0;
      for (const member of members) {
        for (const id of this.links.get(member) ?? []) depth = Math.max(depth, (this.groups.get(id)?.depth ?? -1) + 1);
      }
      const group: NameGroup = { depth, members };
      for (const member of members) this.groups.set(member, group);
    }
  }

  /** Titled bodies come last: nothing is named after their text. */
  private depthOf(id: string): number {
    return this.groups.get(id)?.depth ?? Infinity;
  }

  private isUntitled(id: string): boolean {
    return isUntitled(this.rows.get(id));
  }

  private targetsOf(id: string): string[] {
    let targets = this.targets.get(id);
    if (!targets) {
      targets = chipTargets(this.rows.get(id)?.content ?? '');
      this.targets.set(id, targets);
    }
    return targets;
  }

  private namesRead(id: string): string | null {
    const row = this.rows.get(id);
    return row ? namesOf(row, this.ownNameOf(row)) : null;
  }

  private ownNameOf(row: EntityRow): string {
    let name = this.ownNames.get(row.id);
    if (name === undefined) this.ownNames.set(row.id, (name = ownName(row)));
    return name;
  }
}

/**
 * The strongly connected components reached from `roots` through `next`, each after every one it
 * leads to (Tarjan's algorithm, without recursion: a chain can be thousands long).
 */
function groupsOf(roots: Iterable<string>, next: (id: string) => readonly string[]): string[][] {
  interface Visit {
    id: string;
    index: number;
    low: number;
    targets: readonly string[];
    at: number;
    /** In a group already. */
    closed: boolean;
  }
  const visits = new Map<string, Visit>();
  const open: Visit[] = []; // visited, not in a group yet
  const groups: string[][] = [];
  for (const root of roots) {
    if (visits.has(root)) continue;
    const path: Visit[] = [];
    const enter = (id: string) => {
      const visit = { id, index: visits.size, low: visits.size, targets: next(id), at: 0, closed: false };
      visits.set(id, visit);
      open.push(visit);
      path.push(visit);
    };
    enter(root);
    while (path.length > 0) {
      const visit = path[path.length - 1];
      const targetId = visit.targets[visit.at++];
      if (targetId !== undefined) {
        const seen = visits.get(targetId);
        if (!seen) enter(targetId);
        else if (!seen.closed) visit.low = Math.min(visit.low, seen.index);
        continue;
      }
      path.pop();
      if (path.length > 0) path[path.length - 1].low = Math.min(path[path.length - 1].low, visit.low);
      if (visit.low < visit.index) continue;
      const members = open.splice(open.lastIndexOf(visit));
      for (const member of members) member.closed = true;
      groups.push(members.map((member) => member.id));
    }
  }
  return groups;
}

function isUntitled(row: EntityRow | null | undefined): boolean {
  return !!row && !row.title?.trim();
}

/** The ids a body's chips point at: unique, sorted. */
function chipTargets(content: string): string[] {
  return [...new Set(extractChips(content).map((chip) => chip.targetId).filter(Boolean))].sort();
}

/** What an entity may be named after: its chips' targets, or none once a title fixes its name. */
function nameTargets(row: EntityRow | null): string[] {
  return row && isUntitled(row) ? chipTargets(row.content) : [];
}

/** Its name without its links: what a chip in a loop reads. */
function ownName(row: EntityRow): string {
  return getDisplayName(row, row.title?.trim() ? '' : extractPlainText(row.content));
}

/** Both names a chip may read; either can change without the other. */
function namesOf(row: EntityRow, own: string): string {
  return `${getDisplayName(row)}\n${own}`;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
