// Display names for visible untitled 2-slot relations in the list ("Alpha → Beta", decision #152).
import { useEffect, useState } from 'react';
import { getDisplayName } from '../core/tiptap';
import type { Entity } from '../core/types';
import { relationName } from '../inspector/connections';
import { graphStore, type IGraphStore, type RoleWithTarget } from '../store';
import { Reloader } from '../ui/reloader';
import type { ListRow } from './listRows';

const UNTITLED = getDisplayName({ kind: 'relation', content: '' });
const EMPTY: ReadonlyMap<string, string> = new Map();

export const listRelationName = (r: Pick<Entity, 'kind' | 'title' | 'plainText'> & { content?: string }, roles: readonly RoleWithTarget[]): string =>
  r.title?.trim() || r.plainText?.trim() ? getDisplayName(r) : relationName(r, roles);

export const visibleUntitledRelationIds = (rows: readonly ListRow[], shown: readonly number[]): string[] =>
  shown.flatMap((i) => {
    const row = rows[i];
    return row?.kind === 'item' && row.entity.kind === 'relation' && !row.entity.titled && row.entity.name === UNTITLED ? [row.entity.id] : [];
  });

export const loadRelationNames = async (store: Pick<IGraphStore, 'getRelations'>, ids: readonly string[]): Promise<Map<string, string>> =>
  ids.length === 0 ? new Map() : new Map((await store.getRelations(ids)).map(({ relation, roles }) => [relation.id, listRelationName(relation, roles)]));

export function useRelationNames(ids: readonly string[]): ReadonlyMap<string, string> {
  const key = ids.length > 0 ? ids.join(',') : null;
  const [names, setNames] = useState<ReadonlyMap<string, string>>(EMPTY);
  useEffect(() => {
    if (!key) return;
    const reloader = new Reloader({ load: () => loadRelationNames(graphStore, key.split(',')), publish: setNames, onError: (e) => console.error('[AxiomForge]', e) });
    const off = graphStore.subscribe(() => reloader.changed());
    return () => { reloader.stop(); off(); };
  }, [key]);
  return key ? names : EMPTY;
}
