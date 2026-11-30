import {
  completeSetup,
  createPasswordLink,
  getSetup,
  INVITE_DAYS,
  inviteUser,
  listUsers,
  RESET_HOURS,
  ROLES,
  updateUser,
  type Role,
  type SetupLink,
  type TeamUser,
} from "../../auth.js";
import { idParam, need, ok, str, type App, type Ctx, type Deps } from "../http.js";
import { Brand, count, Csrf, day, Flash, Page, render, Shell } from "../views.js";

const ROLE_LABEL: Record<Role, string> = { admin: "Admin", reviewer: "Reviewer", viewer: "Viewer" };
const ROLE_HELP: Record<Role, string> = {
  admin: "Approves exports and deletes, changes settings, manages users",
  reviewer: "Imports files, reviews leads, builds export batches",
  viewer: "Can look at everything, cannot change anything",
};

type Status = "active" | "pending" | "inactive";
const statusOf = (user: TeamUser): Status => (!user.active ? "inactive" : user.pending ? "pending" : "active");

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const text = parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : (parts[0] ?? "?").slice(0, 2);
  return text.toUpperCase();
}

// The same person always gets the same avatar colour.
const tone = (user: TeamUser) => `t${[...(user.name || user.email)].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 6}`;

function lastActive(user: TeamUser, now: Date): string {
  const status = statusOf(user);
  if (status === "pending") return "Pending invite";
  if (status === "inactive") return "Inactive";
  if (!user.last_active_at) return "Not yet active";
  const days = Math.floor((now.getTime() - new Date(user.last_active_at).getTime()) / 86_400_000);
  if (days <= 0) return "Active today";
  if (days === 1) return "Active yesterday";
  if (days < 30) return `Active ${days} days ago`;
  return `Last active ${day(user.last_active_at)}`;
}

// The site's own address as the person's browser sees it, for links an admin copies out.
function siteOrigin(c: Ctx): string {
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  return `${proto}://${c.req.header("host") ?? url.host}`;
}

const SCRIPT = `(function(){
var m=document.querySelector('[data-modal]');
function show(on){if(!m)return;m.hidden=!on;if(on){var f=m.querySelector('input[name=name]');if(f)f.focus()}}
function each(s,fn){[].forEach.call(document.querySelectorAll(s),fn)}
each('[data-open-invite]',function(b){b.addEventListener('click',function(){show(true)})});
each('[data-close-invite]',function(b){b.addEventListener('click',function(){show(false)})});
if(m){m.addEventListener('click',function(e){if(e.target===m)show(false)})}
document.addEventListener('keydown',function(e){if(e.key==='Escape')show(false)});
each('[data-confirm]',function(b){b.addEventListener('click',function(e){if(!confirm(b.getAttribute('data-confirm')))e.preventDefault()})});
each('[data-copy]',function(b){b.addEventListener('click',function(){var v=b.getAttribute('data-copy');
if(navigator.clipboard){navigator.clipboard.writeText(v).then(function(){b.textContent='Copied'},function(){b.textContent='Select the link'})}else{b.textContent='Select the link'}})});
document.addEventListener('click',function(e){each('details.rowmenu[open]',function(d){if(!d.contains(e.target))d.removeAttribute('open')})});
})();`;

export function registerUserRoutes(app: App, { db }: Deps): void {
  // The page is also what the invite and reset actions answer with, so the one-time link is
  // shown straight away and never travels in an address.
  async function usersPage(c: Ctx, link?: SetupLink) {
    const session = need(c, "admin");
    const all = await listUsers(db);
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const role = ROLES.find((value) => value === c.req.query("role"));
    const status = (["pending", "inactive"] as const).find((value) => value === c.req.query("status"));
    const filter = link ? "all" : (role ?? status ?? "all");
    const shown = all.filter(
      (user) =>
        (!q || link || user.name.toLowerCase().includes(q) || user.email.includes(q)) &&
        (filter === "all" || user.role === filter || statusOf(user) === filter),
    );
    const now = new Date();
    const href = (key: string) => {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (ROLES.includes(key as Role)) params.set("role", key);
      else if (key !== "all") params.set("status", key);
      const text = params.toString();
      return text ? `/users?${text}` : "/users";
    };
    const chips: [key: string, label: string, n: number][] = [
      ["all", "All", all.length],
      ...ROLES.map((value): [string, string, number] => [value, ROLE_LABEL[value], all.filter((user) => user.role === value).length]),
      ["pending", "Pending", all.filter((user) => statusOf(user) === "pending").length],
      ["inactive", "Inactive", all.filter((user) => statusOf(user) === "inactive").length],
    ];
    const url = link ? `${siteOrigin(c)}/setup-password?token=${link.token}` : "";

    return render(
      c,
      <Page
        c={c}
        title="Team members"
        active="users"
        crumb="Users"
        sub="Manage who can sign in to the Lead Engine. Admins invite people, change roles and deactivate accounts."
        aside={
          <button type="button" class="primary lift" data-open-invite>
            + Invite user
          </button>
        }
      >
        {link ? (
          <div class="card linknote" role="status">
            <strong>{link.kind === "invite" ? `Invite created for ${link.name}.` : `Password reset link created for ${link.name}.`}</strong>
            <span class="small">
              {link.kind === "invite" ? "Signup link" : "Reset link"} for {link.email}. Send it to them yourself: the app sends no email.
              It works once and expires in {link.kind === "invite" ? `${INVITE_DAYS} days` : `${RESET_HOURS} hours`}.
              {link.kind === "reset" ? " Their current password keeps working until they use it." : ""}
            </span>
            <div class="copyrow">
              <div class="copylink">{url}</div>
              <button type="button" class="sm" data-copy={url}>
                Copy
              </button>
            </div>
            <span class="muted tiny">
              This link is shown only now. If it gets lost, open the person's menu and make a new one; the old one then stops working.
            </span>
          </div>
        ) : null}

        <div class="card flush" style="overflow:visible">
          <div class="utool">
            <form method="get" action="/users">
              {role ? <input type="hidden" name="role" value={role} /> : null}
              {status ? <input type="hidden" name="status" value={status} /> : null}
              <input type="search" name="q" value={q} placeholder="Search by name or email" aria-label="Search team members" />
              <button class="sm" type="submit">
                Search
              </button>
              {q ? (
                <a class="btn sm" href="/users">
                  Clear
                </a>
              ) : null}
            </form>
            <nav class="fchips" aria-label="Team member filters">
              {chips.map(([key, label, n]) => (
                <a href={href(key)} class={filter === key ? "on" : ""} aria-current={filter === key ? "page" : undefined}>
                  {label} <b>{count(n)}</b>
                </a>
              ))}
            </nav>
          </div>
          <table class="users">
            <thead>
              <tr>
                <th>Member</th>
                <th>Role</th>
                <th>Last active</th>
                <th class="wide">Invited by</th>
                <th aria-label="Actions"></th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? (
                <tr>
                  <td colspan={5}>
                    <div class="empty">
                      <strong style="color:var(--ink)">No team members match this view.</strong>
                      <div>Try a different search or filter.</div>
                    </div>
                  </td>
                </tr>
              ) : null}
              {shown.map((user) => {
                const state = statusOf(user);
                return (
                  <tr>
                    <td>
                      <div class="member">
                        <span class={`avatar ${tone(user)}`}>{initials(user.name)}</span>
                        <span style="display:grid;min-width:0">
                          <span>
                            <strong>{user.name}</strong>
                            {user.id === session.user.id ? <span class="muted"> (you)</span> : null}{" "}
                            {state === "pending" ? <span class="rb pending">Invited</span> : null}
                            {state === "inactive" ? <span class="rb">Inactive</span> : null}
                          </span>
                          <span class="em clip">{user.email}</span>
                        </span>
                      </div>
                    </td>
                    <td>
                      <span class={`rb ${user.role}`}>{ROLE_LABEL[user.role]}</span>
                    </td>
                    <td>
                      <span class={`dot ${state === "active" && user.last_active_at ? "ok" : ""}`} style="margin-right:8px"></span>
                      {lastActive(user, now)}
                    </td>
                    <td class="wide muted">{user.invited_by_name ?? "–"}</td>
                    <td style="text-align:right">
                      <details class="rowmenu">
                        <summary aria-label={`Actions for ${user.name}`}>•••</summary>
                        <div class="menu">
                          {ROLES.filter((value) => value !== user.role).map((value) => (
                            <form method="post" action={`/users/${user.id}/role`}>
                              <Csrf session={session} />
                              <input type="hidden" name="role" value={value} />
                              <button type="submit" data-confirm={`Change ${user.name} to ${ROLE_LABEL[value]}?`}>
                                Change role to {ROLE_LABEL[value]}
                              </button>
                            </form>
                          ))}
                          {user.active ? (
                            <form method="post" action={`/users/${user.id}/password-link`}>
                              <Csrf session={session} />
                              <button
                                type="submit"
                                data-confirm={
                                  user.pending
                                    ? `Make a new signup link for ${user.name}? The earlier one stops working.`
                                    : `Make a password reset link for ${user.name}?`
                                }
                              >
                                {user.pending ? "New signup link" : "Reset password"}
                              </button>
                            </form>
                          ) : null}
                          <form method="post" action={`/users/${user.id}/${user.active ? "deactivate" : "reactivate"}`}>
                            <Csrf session={session} />
                            <button
                              type="submit"
                              class={user.active ? "bad" : ""}
                              data-confirm={
                                user.active
                                  ? `Deactivate ${user.name}? They are signed out and cannot sign in until reactivated.`
                                  : `Reactivate ${user.name}?`
                              }
                            >
                              {user.active ? "Deactivate user" : "Reactivate user"}
                            </button>
                          </form>
                        </div>
                      </details>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div class="ufoot">
            <span>
              Showing {count(shown.length)} of {count(all.length)} members.
            </span>
            <span>
              Roles: <strong>Admin</strong>, <strong>Reviewer</strong> and <strong>Viewer</strong>. Accounts are deactivated, never
              deleted, so the audit log keeps who did what.
            </span>
          </div>
        </div>

        <div class="backdrop" data-modal hidden>
          <section class="modal" role="dialog" aria-modal="true" aria-labelledby="invite-title">
            <form method="post" action="/users/invites">
              <Csrf session={session} />
              <header>
                <span class="eyebrow soft">Invite a user</span>
                <h2 id="invite-title">Add a teammate to the Lead Engine</h2>
                <span class="muted small">You get a signup link to send them. They choose their own password.</span>
              </header>
              <div class="body">
                <label>
                  Name
                  <input type="text" name="name" required placeholder="First and last name" autocomplete="off" />
                </label>
                <label>
                  Email address
                  <input type="email" name="email" required placeholder="teammate@referrizer.com" autocomplete="off" />
                </label>
                <div class="rolegrid">
                  {ROLES.map((value) => (
                    <label class="rolecard">
                      <span class="t">
                        <input type="radio" name="role" value={value} checked={value === "reviewer"} /> {ROLE_LABEL[value]}
                      </span>
                      <span class="muted tiny">{ROLE_HELP[value]}</span>
                    </label>
                  ))}
                </div>
              </div>
              <footer>
                <button type="button" data-close-invite>
                  Cancel
                </button>
                <button type="submit" class="primary">
                  Create invite
                </button>
              </footer>
            </form>
          </section>
        </div>
        <script dangerouslySetInnerHTML={{ __html: SCRIPT }} />
      </Page>,
    );
  }

  app.get("/users", (c) => usersPage(c));

  app.post("/users/invites", async (c) => {
    const session = need(c, "admin");
    const form = c.get("form");
    const link = await inviteUser(db, session.user, { name: str(form, "name"), email: str(form, "email"), role: str(form, "role") });
    return usersPage(c, link);
  });

  app.post("/users/:id/password-link", async (c) => {
    const session = need(c, "admin");
    const link = await createPasswordLink(db, session.user, idParam(c));
    return usersPage(c, link);
  });

  app.post("/users/:id/role", async (c) => {
    const session = need(c, "admin");
    const role = str(c.get("form"), "role");
    await updateUser(db, session.user, { userId: idParam(c), role });
    return ok(c, "/users", `Role changed to ${ROLE_LABEL[role as Role] ?? role}.`);
  });

  app.post("/users/:id/deactivate", async (c) => {
    const session = need(c, "admin");
    await updateUser(db, session.user, { userId: idParam(c), active: false });
    return ok(c, "/users", "Account deactivated. That person is signed out and cannot sign in.");
  });

  app.post("/users/:id/reactivate", async (c) => {
    const session = need(c, "admin");
    await updateUser(db, session.user, { userId: idParam(c), active: true });
    return ok(c, "/users", "Account reactivated.");
  });
}

// Reached from a signup or reset link, before anyone is signed in. The link is the only key.
export function registerSetupRoutes(app: App, { db }: Deps): void {
  app.get("/setup-password", async (c) => {
    const token = c.req.query("token") ?? "";
    const setup = await getSetup(db, token);
    return render(
      c,
      <Shell title="Set your password">
        <div class="login">
          <Brand />
          <div class="card">
            {setup ? (
              <form method="post" action="/setup-password">
                <input type="hidden" name="token" value={token} />
                <div>
                  <h2 style="margin:0">{setup.pending ? `Welcome, ${setup.name}` : "Set a new password"}</h2>
                  <span class="muted small">
                    {setup.pending ? "Create a password for" : "Choose a new password for"} {setup.email}.
                  </span>
                </div>
                <Flash c={c} inline />
                <label>
                  Password (10+ characters)
                  <input id="password" type="password" name="password" required minlength={10} autofocus autocomplete="new-password" />
                </label>
                <label>
                  Confirm password
                  <input id="confirm" type="password" name="confirm" required minlength={10} autocomplete="new-password" />
                </label>
                <button class="primary lift" type="submit">
                  Save password
                </button>
              </form>
            ) : (
              <div style="display:grid;gap:12px">
                <h2 style="margin:0">This link is no longer valid</h2>
                <span class="muted small">
                  It may have been used already, replaced by a newer one, or expired. Ask an admin for a new link.
                </span>
                <a class="btn" href="/login">
                  Go to sign in
                </a>
              </div>
            )}
          </div>
        </div>
      </Shell>,
    );
  });

  app.post("/setup-password", async (c) => {
    const form = c.get("form");
    await completeSetup(db, { token: str(form, "token"), password: str(form, "password"), confirm: str(form, "confirm") });
    return ok(c, "/login", "Password saved. You can sign in now.");
  });
}
