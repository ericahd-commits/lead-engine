import { decideApproval, listApprovals, type ApprovalListItem } from "../../approvals.js";
import { startEnrichRun } from "../../enrich.js";
import { can, idParam, isUserError, localPath, need, ok, str, withMessage, type App, type Deps } from "../http.js";
import { APPROVAL_KIND as KIND, APPROVAL_WHAT as WHAT, approveLabel, Chip, Csrf, Estimate, Page, render, when } from "../views.js";

/** One line naming what is being asked for, e.g. "Export a batch of leads #3". */
export function approvalTitle(item: ApprovalListItem): string {
  return `${WHAT[item.subject_type] ?? item.subject_type} #${item.subject_id}`;
}

function subjectLink(item: ApprovalListItem): string | null {
  if (item.subject_type === "export_batch") return `/exports/${item.subject_id}`;
  if (item.subject_type === "enrich_run") return "/enrich";
  if (item.subject_type === "run" && item.status === "pending") return `/imports/${item.subject_id}`;
  if ((item.subject_type === "dnc_list" || item.subject_type === "known_list") && item.status === "pending") return "/checks";
  return null;
}

export function registerApprovalRoutes(app: App, { db, config, fetchImpl }: Deps): void {
  app.get("/approvals", async (c) => {
    const session = c.get("session");
    const all = await listApprovals(db, 200);
    const pending = all.filter((item) => item.status === "pending");
    const decided = all.filter((item) => item.status !== "pending");
    const admin = can(session, "admin");

    return render(
      c,
      <Page
        c={c}
        title="Approvals"
        active="approvals"
        sub="Exports, deletes and paid enrichment runs happen only after an admin approves them. An admin confirms a request in a popup on the page it was made on; what was left waiting, or asked by someone who cannot approve it, is decided here."
      >
        {config.requireSecondApprover ? (
          <div class="note warn">Two-person rule is on: the person who asked cannot be the one who approves.</div>
        ) : null}
        {pending.length === 0 ? (
          <div class="card empty" style="display:grid;gap:4px">
            <strong style="color:var(--ink)">Nothing is waiting</strong>
            <span class="small">Export and delete requests show up here for an admin to decide.</span>
          </div>
        ) : null}
        {pending.map((item) => {
          const link = subjectLink(item);
          const own = config.requireSecondApprover && item.requested_by === session.user.id;
          return (
            <form method="post" action={`/approvals/${item.id}/decide`} class="card flush">
              <Csrf session={session} />
              <div class="pad" style="display:grid;gap:14px">
                <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap">
                  <div style="display:grid;gap:2px;min-width:0">
                    <span class="eyebrow">{KIND[item.subject_type] ?? item.subject_type}</span>
                    <h2 style="margin:0;font-size:18px">
                      {approvalTitle(item)}{" "}
                      {link ? (
                        <a class="small" href={link} style="font-weight:600">
                          Open
                        </a>
                      ) : null}
                    </h2>
                    <span class="muted small">
                      Requested by {item.requester_name} on {when(item.requested_at)}
                      {item.note ? ` · "${item.note}"` : ""}
                    </span>
                  </div>
                  <Chip value="pending" />
                </div>
                <Estimate data={item.estimate_json} />
                {item.estimate_json.dncNeverLoaded === true ? (
                  <div class="note warn">
                    <b>No DNC list is loaded.</b> Approving this exports leads that have not been scrubbed against any
                    do-not-call list.
                  </div>
                ) : null}
              </div>
              <div class="card-f">
                {admin && !own ? (
                  <>
                    <input
                      class="fill"
                      type="text"
                      name="note"
                      placeholder="Note (optional)"
                      aria-label="Note for this decision"
                      style="width:auto"
                    />
                    {/* Pressing Enter in the note box must never count as a decision. */}
                    <button type="submit" name="decision" value="" hidden tabindex={-1} aria-hidden="true"></button>
                    <button class="danger" type="submit" name="decision" value="reject">
                      Reject
                    </button>
                    <button class="primary lift" type="submit" name="decision" value="approve">
                      {approveLabel(item)}
                    </button>
                  </>
                ) : (
                  <span class="fill muted small">
                    {own ? "You asked for this, so another admin has to decide." : "An admin has to decide this."}
                  </span>
                )}
              </div>
            </form>
          );
        })}

        <div class="card flush">
          <div class="card-h">
            <h2>Decided</h2>
          </div>
          {decided.length === 0 ? (
            <div class="empty">No decisions yet.</div>
          ) : (
            <div class="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Request</th>
                    <th>Outcome</th>
                    <th>Asked by</th>
                    <th>Decided by</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {decided.map((item) => {
                    const link = subjectLink(item);
                    const label = approvalTitle(item);
                    return (
                      <tr>
                        <td>{link ? <a href={link}>{label}</a> : label}</td>
                        <td>
                          <Chip value={item.status === "used" ? "approved" : item.status} />
                        </td>
                        <td>
                          {item.requester_name}
                          <div class="tiny muted">{when(item.requested_at)}</div>
                        </td>
                        <td>
                          {item.decider_name ?? <span class="muted">—</span>}
                          <div class="tiny muted">{when(item.decided_at)}</div>
                        </td>
                        <td>{item.decision_note}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Page>,
    );
  });

  app.post("/approvals/:id/decide", async (c) => {
    const session = need(c, "admin");
    const form = c.get("form");
    const decision = str(form, "decision");
    // A decision made in the popup of another page goes back to that page.
    const back = localPath(str(form, "back"));
    const home = back || "/approvals";
    if (decision !== "approve" && decision !== "reject") return c.redirect(withMessage(home, "err", "Choose approve or reject."), 303);
    const result = await decideApproval(db, config, {
      user: session.user,
      approvalId: idParam(c),
      approve: decision === "approve",
      note: str(form, "note"),
    });
    if (result.outcome === "void") return c.redirect(withMessage(home, "err", result.message), 303);
    if (result.outcome === "approved" && result.subjectType === "enrich_run" && result.subjectId) {
      try {
        await startEnrichRun(db, config, fetchImpl ?? ((url, init) => fetch(url, init)), { user: session.user, runId: result.subjectId });
      } catch (error) {
        if (!isUserError(error)) throw error;
        // The approval stands; the run can be started again from the Enrich page.
        return c.redirect(withMessage("/enrich", "err", `Approved, but the run did not start: ${(error as Error).message}`), 303);
      }
      return ok(c, "/enrich", "Approved. The enrichment run has started; results appear on this page when it finishes.");
    }
    // An approved batch lands on its own page, where the download button now is.
    if (result.outcome === "approved" && result.subjectType === "export_batch" && result.subjectId) return ok(c, `/exports/${result.subjectId}`, result.message);
    // The page of an import that was just deleted is gone.
    if (result.outcome === "approved" && result.subjectType === "run" && back.split("?")[0] === `/imports/${result.subjectId}`) return ok(c, "/imports", result.message);
    return ok(c, home, result.message);
  });
}
