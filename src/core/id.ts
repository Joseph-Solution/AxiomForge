import { monotonicFactory } from 'ulid';

const factory = monotonicFactory();

/** New globally unique, lexicographically sortable ID (monotonic within one process). */
export function newId(): string {
  return factory();
}
