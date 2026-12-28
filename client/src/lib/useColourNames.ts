import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';

/**
 * The colours this customer has defined, for the Colour box on a goods line
 * (`GET /api/colours/names` over `services/customerColour.ts`; 2026-12-28).
 *
 * **Names and nothing else**, which is the scoping that matters: the
 * composition — masterbatch, vendor, dosage — is formulation data, and a
 * document's line editor has no business carrying it. That is decided by the
 * endpoint rather than here, so no client can ask for more.
 *
 * One hook rather than a copy per form. Four documents offer the box — the
 * quotation, the proforma, the sales order and the commercial invoice, which
 * are the four the colour rule is asked of — and four queries for one list is
 * four things to keep in step.
 *
 * **Keyed on the customer**, so changing who a draft is for changes the
 * suggestions with it; asked only once there is a customer, since the question
 * is meaningless without one and the endpoint would answer `[]` anyway.
 *
 * The route needs `product: view`, which Sales, Logistics and Production all
 * hold — so it can never be asked by somebody who could not have read it.
 */
export function useColourNames(customerId: number | '' | null | undefined): string[] {
  const id = Number(customerId) || 0;
  const { data } = useQuery({
    queryKey: ['colour-names', String(id)],
    queryFn: () => api.get<string[]>(`/api/colours/names?customer_id=${id}`),
    enabled: id > 0,
  });
  return data ?? [];
}
