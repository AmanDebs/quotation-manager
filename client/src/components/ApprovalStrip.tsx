import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { ApprovalStatus, DocumentFinding } from '../types';
import { useCan, useUser } from '../App';
import { Button, Textarea, ErrorText } from './ui';
import { fmtDate } from '../lib/format';
import { splitChecks } from '../lib/checks';

const styles: Record<ApprovalStatus, { bg: string; label: string }> = {
  not_submitted: { bg: 'bg-slate-100 text-slate-700', label: 'Not submitted for approval' },
  pending: { bg: 'bg-amber-50 text-amber-800', label: 'Awaiting manager approval' },
  approved: { bg: 'bg-green-50 text-green-800', label: 'Approved' },
  rejected: { bg: 'bg-red-50 text-red-800', label: 'Rejected by manager' },
};

/**
 * Approval banner + actions shown on quotation / proforma / invoice forms.
 * Employees submit; managers approve or reject inline.
 */
export default function ApprovalStrip({
  docType, docId, status, approvedByName, approvedAt, note, queryKey, checks,
}: {
  docType: 'quotations' | 'proformas' | 'invoices' | 'credit-notes';
  docId: number;
  status: ApprovalStatus;
  approvedByName?: string | null;
  approvedAt?: string;
  note?: string;
  queryKey: string;
  /**
   * What the server says is still missing. Optional so a server not yet
   * redeployed reads as "nothing to report" rather than throwing.
   */
  checks?: DocumentFinding[];
}) {
  const can = useCan();
  // Approve vs Submit for Approval
  const isManager = can('approval','full');
  /*
   * Read by name, not through `can()`, and for the reason `Rule.override`
   * gives on the server: `approval: full` belongs to Sales too, so a check on
   * that would offer the override to the people it is there to hold.
   */
  const isSuperAdmin = useUser()?.team_role === 'super_admin';
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  const [rejectNote, setRejectNote] = useState('');

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: [queryKey, String(docId)] });
    queryClient.invalidateQueries({ queryKey: ['approvals'] });
    queryClient.invalidateQueries({ queryKey: ['approval-count'] });
  };

  const submit = useMutation({
    mutationFn: () => api.post(`/api/${docType}/${docId}/submit`),
    onSuccess: invalidate,
  });
  const decide = useMutation({
    mutationFn: (vars: { approve: boolean; note: string }) => api.post(`/api/${docType}/${docId}/approve`, vars),
    onSuccess: () => { invalidate(); setRejecting(false); setRejectNote(''); },
  });

  const s = styles[status];
  /*
   * Shown here rather than left to the 422. The server refuses an approval a
   * blocking finding applies to, and a button that fails when pressed teaches
   * people to press it twice — so the reasons sit above the button and the
   * button itself goes quiet.
   */
  const approved = status === 'approved';
  // One rule, shared with the PDF button on the form around this — see
  // `lib/checks.ts` for which findings a Super Admin or an approval lifts.
  const { blocking, lifted: signOff, warnings } = splitChecks(checks, { superAdmin: isSuperAdmin, approved });
  /*
   * Why the button is quiet, in the words of whatever is actually stopping it.
   * A money block tells somebody to go and fill a form in on another page,
   * where *finish the document first* would send them looking at this one.
   */
  const blockTitle = blocking.length
    ? blocking.every((c) => c.override)
      ? 'A Super Admin has to approve this one — see below'
      : 'Finish the document first — see below'
    : undefined;

  return (
    <div className={`mb-4 rounded-md px-3 py-2 text-sm ${s.bg}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-medium">{s.label}</span>
          {status === 'approved' && approvedByName && (
            <span className="ml-1 opacity-80">by {approvedByName}{approvedAt ? ` on ${fmtDate(approvedAt.slice(0, 10))}` : ''}</span>
          )}
          {status === 'rejected' && note && <div className="mt-0.5 opacity-90">Reason: {note}</div>}
          {status === 'not_submitted' && (
            <div className="mt-0.5 text-xs opacity-80">
              {isManager
                ? 'Approve it yourself to unlock sending, or just set the status directly.'
                : 'A manager must approve this before it can be marked as sent.'}
            </div>
          )}
        </div>
        <div className="flex gap-2">
          {(status === 'not_submitted' || status === 'rejected') && (
            <Button
              onClick={() => submit.mutate()}
              disabled={submit.isPending || blocking.length > 0}
              title={blockTitle}
            >
              {isManager ? 'Approve' : 'Submit for Approval'}
            </Button>
          )}
          {isManager && status === 'pending' && (
            <>
              <Button
                onClick={() => decide.mutate({ approve: true, note: '' })}
                disabled={decide.isPending || blocking.length > 0}
                title={blockTitle}
              >
                Approve
              </Button>
              {/* Rejecting is never blocked: an unfinished document that could
                  not be rejected would be stuck in `pending` for good. */}
              <Button variant="danger" onClick={() => setRejecting(true)}>Reject</Button>
            </>
          )}
        </div>
      </div>
      {rejecting && (
        <div className="mt-2 space-y-2">
          <Textarea rows={2} value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} placeholder="Reason for rejection…" />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRejecting(false)}>Cancel</Button>
            <Button variant="danger" onClick={() => decide.mutate({ approve: false, note: rejectNote })} disabled={decide.isPending}>
              Confirm Rejection
            </Button>
          </div>
        </div>
      )}
      {blocking.length > 0 && (
        <div className="mt-2 rounded-md bg-white/70 px-3 py-2 text-sm ring-1 ring-red-200">
          <div className="font-medium text-red-800">Not ready to approve</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-red-900/90">
            {blocking.map((c) => <li key={c.key}>{c.message}</li>)}
          </ul>
        </div>
      )}
      {signOff.length > 0 && (
        /*
         * Drawn apart from the warnings because it is neither a warning nor a
         * refusal — before approval it is what approving this document
         * decides, and after it, what approving it decided. Everybody else
         * gets the same finding as a refusal above, with its own sentence
         * saying who to ask.
         */
        <div className="mt-2 rounded-md bg-white/70 px-3 py-2 text-sm ring-1 ring-blue-200">
          <div className="font-medium text-blue-800">
            {approved ? 'Approved with this still outstanding:' : 'Approving this overrides:'}
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-blue-900/90">
            {signOff.map((c) => <li key={c.key}>{c.message}</li>)}
          </ul>
        </div>
      )}
      {warnings.length > 0 && (
        // Worth saying, never worth refusing over — see services/documentChecks.ts.
        <div className="mt-2 rounded-md bg-white/70 px-3 py-2 text-sm ring-1 ring-amber-200">
          <div className="font-medium text-amber-800">Worth checking</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-amber-900/90">
            {warnings.map((c) => <li key={c.key}>{c.message}</li>)}
          </ul>
        </div>
      )}
      <ErrorText error={submit.error ?? decide.error} />
    </div>
  );
}
