import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { Carrier } from '../types';

/**
 * The shipping lines, from the server's own vocabulary
 * (`GET /api/despatches/carriers` over `services/carriers.ts`).
 *
 * **Fetched rather than compiled in**, the rule `/auth/me` and the permissions
 * matrix already follow: the link a cell opens is built on the server from
 * `code`, so a second list here is exactly how the picker comes to offer a
 * line the link builder does not know — and the dead link that follows reads
 * as the app having lost the shipment.
 *
 * One hook rather than a copy per form. Two forms write this field — the
 * dispatch form and the invoice tracker's revise dialog — and two queries
 * for one list is two things to keep in step.
 *
 * It is asked only where the field is drawn, which is behind `dispatch: full`
 * on both; the route itself needs `dispatch: view` through the mount, so the
 * question can never be put by somebody the save would refuse.
 */
export function useCarriers(enabled = true): Carrier[] {
  const { data } = useQuery({
    queryKey: ['carriers'],
    queryFn: () => api.get<Carrier[]>('/api/despatches/carriers'),
    // The list changes with a release, not with a save.
    staleTime: Infinity,
    enabled,
  });
  return data ?? [];
}

/**
 * Which line a container number suggests, or `''` where it suggests nothing.
 *
 * `suggestCarrier` in `services/carriers.ts`, read off the prefixes that
 * answer rides rather than a copy of them — which is why the endpoint sends
 * `prefixes` at all. The owner code is the **first four letters** (ISO 6346),
 * and **silence is the common answer and the right one**: a leasing company's
 * box (`TCNU` Triton, `GESU` Genstar) says nothing about who is carrying it,
 * and on the client's own screen half the numbers are of that kind. So this
 * fills a blank picker and never overrides a pick.
 */
export function suggestCarrier(carriers: Carrier[], container: string): string {
  const prefix = String(container ?? '').trim().toUpperCase().slice(0, 4);
  if (prefix.length < 4) return '';
  return carriers.find((c) => c.prefixes.includes(prefix))?.code ?? '';
}
