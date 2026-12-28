// Display names for visible untitled 2-slot relations in the list ("Alpha → Beta", decision #152).
import { useEffect, useState } from 'react';
import { getDisplayName } from '../core/tiptap';
import type { Entity, EntitySummary } from '../core/types';
import { relationName } from '../inspector/connections';
import { graphStore, type IGraphStore, type RoleWithTarget } from '../store';
import { Reloader } from '../ui/reloader';
import type { ListRow } from './listRows';

const UNTITLED = getDisplayName({ kind: 'relation', content: '' });
const EMPTY: ReadonlyMap<string, string> = new Map();

export const listRelationName = (r: Pick<Entity, 'kind' | 'title' | 'plainText'> & { content?: string }, roles: readonly RoleWithTarget<Pick<Entity, 'kind' | 'title' | 'plainText'> & { content?: string }>[]): string =>
  r.title?.trim() || r.plainText?.trim() ? getDisplayName(r) : relationName(r, roles);

export const isUntitledRelationSummary = (e: Pick<EntitySummary, 'kind' | 'titled' | 'name'>): boolean =>
  e.kind === 'relation' && !e.titled && e.name === UNTITLED;

export const overlayRelationName = (e: EntitySummary, names: ReadonlyMap<string, string>): EntitySummary => {
  const n = isUntitledRelationSummary(e) ? names.get(e.id) : undefined;
  return n && n !== e.name ? { ...e, name: n } : e;
};

export const relationKey = (ids: readonly string[]): string | null => (ids.length > 0 ? JSON.stringify(ids) : null);
export const parseRelationKey = (key: string): string[] => JSON.parse(key) as string[];

export const visibleUntitledRelationIds = (rows: readonly ListRow[], shown: readonly number[]): string[] =>
  shown.flatMap((i) => {
    const row = rows[i];
    return row?.kind === 'item' && isUntitledRelationSummary(row.entity) ? [row.entity.id] : [];
  });

export const loadRelationNames = async (store: Pick<IGraphStore, 'getRelations'>, ids: readonly string[]): Promise<Map<string, string>> =>
  ids.length === 0 ? new Map() : new Map((await store.getRelations(ids)).map(({ relation, roles }) => [relation.id, listRelationName(relation, roles)]));

export function useRelationNames(ids: readonly string[]): ReadonlyMap<string, string> {
  const key = relationKey(ids);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(EMPTY);
  if (!key && names.size > 0) setNames(EMPTY);
  useEffect(() => {
    if (!key) return;
    const reloader = new Reloader({ load: () => loadRelationNames(graphStore, parseRelationKey(key)), publish: setNames, onError: (e) => console.error('[AxiomForge]', e) });
    const off = graphStore.subscribe(() => reloader.changed());
    return () => { reloader.stop(); off(); };
  }, [key]);
  return key ? names : EMPTY;
}
