import { Select } from './ui';
import type { Carrier } from '../types';

/**
 * Which shipping line a container sailed with.
 *
 * **One control, two callers** — the dispatch form and the invoice tracker's
 * revise dialog — rather than two copies, the call `SuggestInput` and
 * `SegmentedTabs` already record: two copies of a control is how the two come
 * to offer different things about the same field.
 *
 * The options are the server's own vocabulary, handed in rather than compiled
 * here (`lib/useCarriers.ts` says why), so the picker cannot offer a code the
 * link builder does not know.
 *
 * **A value the list does not hold is kept and says so**, listed first and
 * marked — the `unitOptions` rule and the one `CustomerSelect` follows for a
 * disabled customer: the column takes free text, so a trip may already name a
 * forwarder nobody has added, and clearing it on the next ordinary save would
 * destroy a record to tidy a dropdown. Such a line prints its own name without
 * a link until *Tracking link* gives that shipment one, which is the escape
 * for anything no carrier's page can answer.
 */
export function CarrierPicker({ carriers, value, onChange, disabled }: {
  carriers: Carrier[];
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
}) {
  const held = String(value ?? '').trim();
  const offList = held && !carriers.some((c) => c.code === held);
  return (
    <Select value={held} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      <option value="">— not recorded —</option>
      {offList && <option value={held}>{held} — not on the list</option>}
      {carriers.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
    </Select>
  );
}
